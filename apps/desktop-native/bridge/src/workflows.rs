use super::*;
use crate::native_bridge::required_bounded;

const WORKFLOW_POLICIES_SCHEMA_VERSION: u64 = 1;

fn workflow_policies_path() -> Result<PathBuf, String> {
    let root = dirs::config_dir().ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_DIR_UNAVAILABLE")?;
    Ok(root
        .join("com.moretea.forge.desktop")
        .join("workflow-policies.json"))
}

fn valid_workflow_policy_id(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty() && trimmed.len() <= 160 && !trimmed.chars().any(|c| c.is_control())
}

pub(super) fn load_workflow_policies_from_path(path: &Path) -> Result<Vec<Value>, String> {
    let text = match fs::read_to_string(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("FORGE_DESKTOP_WORKFLOW_POLICIES_READ_FAILED".into()),
    };
    if text.len() > 512 * 1024 {
        return Err("FORGE_DESKTOP_WORKFLOW_POLICIES_INVALID".into());
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| "FORGE_DESKTOP_WORKFLOW_POLICIES_INVALID".to_string())?;
    if value.get("schemaVersion").and_then(Value::as_u64) != Some(WORKFLOW_POLICIES_SCHEMA_VERSION)
    {
        return Err("FORGE_DESKTOP_WORKFLOW_POLICIES_INVALID".into());
    }
    let rows = value
        .get("policies")
        .and_then(Value::as_array)
        .ok_or("FORGE_DESKTOP_WORKFLOW_POLICIES_INVALID")?;
    let mut normalized = Vec::with_capacity(rows.len());
    for row in rows {
        let workflow_id = row
            .get("workflowId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if !valid_workflow_policy_id(workflow_id) {
            continue;
        }
        normalized.push(json!({
            "workflowId": workflow_id,
            "allowAutoLogin": row.get("allowAutoLogin").and_then(Value::as_bool).unwrap_or(false),
            "requireApprovalBeforeExternalWrite": row
                .get("requireApprovalBeforeExternalWrite")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            "notes": row.get("notes").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
            "updatedAtMs": row.get("updatedAtMs").and_then(Value::as_u64),
        }));
    }
    normalized.sort_by(|a, b| {
        a.get("workflowId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(b.get("workflowId").and_then(Value::as_str).unwrap_or(""))
    });
    Ok(normalized)
}

#[cfg(unix)]
fn persist_workflow_policies_to_path(path: &Path, policies: &[Value]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or("FORGE_DESKTOP_WORKFLOW_POLICIES_WRITE_FAILED")?;
    fs::create_dir_all(parent).map_err(|_| "FORGE_DESKTOP_WORKFLOW_POLICIES_WRITE_FAILED")?;
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
        .map_err(|_| "FORGE_DESKTOP_WORKFLOW_POLICIES_WRITE_FAILED")?;
    let temp = unique_atomic_temp_path(path);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)
        .map_err(|_| "FORGE_DESKTOP_WORKFLOW_POLICIES_WRITE_FAILED")?;
    let payload = json!({
        "schemaVersion": WORKFLOW_POLICIES_SCHEMA_VERSION,
        "policies": policies
    });
    if file.write_all(payload.to_string().as_bytes()).is_err()
        || file.sync_all().is_err()
        || fs::rename(&temp, path).is_err()
    {
        let _ = fs::remove_file(&temp);
        return Err("FORGE_DESKTOP_WORKFLOW_POLICIES_WRITE_FAILED".into());
    }
    Ok(())
}

#[cfg(not(unix))]
fn persist_workflow_policies_to_path(_path: &Path, _policies: &[Value]) -> Result<(), String> {
    Err("FORGE_DESKTOP_WORKFLOW_POLICIES_UNSUPPORTED".into())
}

pub(super) fn save_workflow_policy_to_path(
    path: &Path,
    workflow_id: String,
    allow_auto_login: bool,
    require_approval_before_external_write: bool,
    notes: Option<String>,
) -> Result<Value, String> {
    let workflow_id = workflow_id.trim().to_string();
    if !valid_workflow_policy_id(&workflow_id) {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_INVALID".into());
    }
    let clean_notes = notes
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if clean_notes.as_ref().is_some_and(|value| value.len() > 500) {
        return Err("FORGE_DESKTOP_WORKFLOW_POLICY_NOTES_TOO_LONG".into());
    }
    static WORKFLOW_POLICY_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> =
        std::sync::OnceLock::new();
    let _guard = WORKFLOW_POLICY_LOCK
        .get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .map_err(|_| "FORGE_DESKTOP_WORKFLOW_POLICIES_WRITE_FAILED")?;
    let _file_lock = acquire_local_json_file_lock(path)
        .map_err(|_| "FORGE_DESKTOP_WORKFLOW_POLICIES_WRITE_FAILED")?;
    let mut rows = load_workflow_policies_from_path(path)?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let entry = json!({
        "workflowId": workflow_id,
        "allowAutoLogin": allow_auto_login,
        "requireApprovalBeforeExternalWrite": require_approval_before_external_write,
        "notes": clean_notes,
        "updatedAtMs": now_ms,
    });
    if let Some(existing) = rows
        .iter_mut()
        .find(|row| row.get("workflowId").and_then(Value::as_str) == Some(workflow_id.as_str()))
    {
        *existing = entry;
    } else {
        rows.push(entry);
    }
    rows.sort_by(|a, b| {
        a.get("workflowId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(b.get("workflowId").and_then(Value::as_str).unwrap_or(""))
    });
    persist_workflow_policies_to_path(path, &rows)?;
    Ok(json!({
        "schemaVersion": WORKFLOW_POLICIES_SCHEMA_VERSION,
        "policies": rows
    }))
}

pub(super) fn read_workflow_policies() -> Result<Value, String> {
    let path = workflow_policies_path()?;
    let rows = load_workflow_policies_from_path(&path)?;
    Ok(json!({
        "schemaVersion": WORKFLOW_POLICIES_SCHEMA_VERSION,
        "policies": rows
    }))
}

pub(super) fn save_workflow_policy(
    workflow_id: String,
    allow_auto_login: bool,
    require_approval_before_external_write: bool,
    notes: Option<String>,
) -> Result<Value, String> {
    let path = workflow_policies_path()?;
    save_workflow_policy_to_path(
        &path,
        workflow_id,
        allow_auto_login,
        require_approval_before_external_write,
        notes,
    )
}

fn synthesize_workflow_graph_from_file(path: &str) -> Option<Value> {
    let candidate = PathBuf::from(path);
    if candidate
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    let home = controller_home().ok()?;
    let canonical = fs::canonicalize(&candidate).ok()?;
    let canonical_home = fs::canonicalize(&home).unwrap_or(home);
    if !path_within(&canonical, &canonical_home) {
        return None;
    }
    let meta = fs::metadata(&canonical).ok()?;
    if meta.len() > 512 * 1024 {
        return None;
    }
    let raw = fs::read_to_string(&canonical).ok()?;
    let doc: Value = serde_json::from_str(&raw).ok()?;
    if let Some(graph) = doc.get("graph").filter(|v| v.is_object()) {
        if graph
            .get("nodes")
            .and_then(Value::as_array)
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        {
            return Some(graph.clone());
        }
    }
    let steps = doc.get("steps").and_then(Value::as_array)?;
    if steps.is_empty() {
        return None;
    }
    let mut nodes: Vec<Value> = Vec::with_capacity(steps.len());
    let mut edges: Vec<Value> = Vec::new();
    let mut prev_id: Option<String> = None;
    for (idx, step) in steps.iter().enumerate() {
        let node_id = step
            .get("stepId")
            .or_else(|| step.get("nodeId"))
            .or_else(|| step.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("step-{}", idx + 1));
        let cap_id = step
            .get("capabilityId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let wf_id = step
            .get("workflowId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let script_ref = step
            .get("scriptRef")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let explicit_kind = step.get("kind").and_then(Value::as_str).map(str::to_owned);
        let kind = explicit_kind.unwrap_or_else(|| {
            if wf_id.is_some() {
                "workflow".to_string()
            } else if script_ref.is_some() {
                "script".to_string()
            } else {
                "capability".to_string()
            }
        });
        let mut node = json!({ "nodeId": node_id, "kind": kind });
        if let Some(v) = cap_id {
            node["capabilityId"] = Value::String(v);
        }
        if let Some(v) = wf_id {
            node["workflowId"] = Value::String(v);
        }
        if let Some(v) = script_ref {
            node["scriptRef"] = Value::String(v);
        }
        if let Some(v) = step.get("approvalPrompt").and_then(Value::as_str) {
            node["approvalPrompt"] = Value::String(v.to_string());
        }
        nodes.push(node);
        if let Some(prev) = prev_id {
            edges.push(json!({
                "edgeId": format!("step-edge-{idx}"),
                "from": prev,
                "to": node_id,
                "on": "success"
            }));
        }
        prev_id = Some(node_id);
    }
    Some(json!({ "nodes": nodes, "edges": edges }))
}

pub(super) async fn read_workflow_catalog(project_id: Option<String>) -> Result<Value, String> {
    let mut arguments = json!({});
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    let mut result = call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "list",
            "arguments": arguments,
            "request_id": request_id("workflow-catalog-list")
        }),
    )
    .await?;
    if let Some(workflows) = result.get_mut("workflows").and_then(Value::as_array_mut) {
        for entry in workflows.iter_mut() {
            let has_graph = entry.get("graph").map(|v| !v.is_null()).unwrap_or(false);
            if !has_graph {
                if let Some(path) = entry
                    .pointer("/contentLocation/path")
                    .and_then(Value::as_str)
                {
                    if let Some(graph) = synthesize_workflow_graph_from_file(path) {
                        entry["graph"] = graph;
                    }
                }
            }
        }
    }
    Ok(result)
}

pub(super) async fn execute_workflow(
    workflow_id: String,
    project_id: Option<String>,
    inputs: Option<Value>,
) -> Result<Value, String> {
    let workflow_id = workflow_id.trim().to_string();
    if !valid_workflow_policy_id(&workflow_id) {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_INVALID".into());
    }
    let run_id = request_id("wf-run");
    let mut arguments = json!({
        "workflow_id": workflow_id,
        "run_id": run_id,
        "origin_kind": "user",
        "origin_id": "forge-desktop"
    });
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    if let Some(inputs_obj) = inputs.filter(|v| v.is_object()) {
        arguments["inputs"] = inputs_obj;
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "execute",
            "arguments": arguments,
            "request_id": request_id("workflow-execute")
        }),
    )
    .await
}

pub(super) async fn reconcile_workflow(
    workflow_id: String,
    run_id: String,
    project_id: Option<String>,
) -> Result<Value, String> {
    let workflow_id = workflow_id.trim().to_string();
    if !valid_workflow_policy_id(&workflow_id) {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_INVALID".into());
    }
    let run_id = run_id.trim().to_string();
    if run_id.is_empty() || run_id.len() > 256 {
        return Err("FORGE_DESKTOP_WORKFLOW_RUN_ID_INVALID".into());
    }
    let mut arguments = json!({
        "workflow_id": workflow_id,
        "run_id": run_id,
        "reconciliation_request_id": request_id("wf-reconcile")
    });
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "reconcile",
            "arguments": arguments,
            "request_id": request_id("workflow-reconcile")
        }),
    )
    .await
}

pub(super) async fn sync_first_party_workflows(
    reinstall_uninstalled: Option<bool>,
) -> Result<Value, String> {
    let mut arguments = json!({});
    if reinstall_uninstalled == Some(true) {
        arguments["reinstall_uninstalled"] = Value::Bool(true);
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "sync_first_party",
            "arguments": arguments,
            "request_id": request_id("workflow-sync-first-party")
        }),
    )
    .await
}

pub(super) fn is_workflow_bridge_command(op: &str) -> bool {
    matches!(
        op,
        "read_workflow_catalog"
            | "sync_first_party_workflows"
            | "execute_workflow"
            | "reconcile_workflow"
            | "set_workflow_lifecycle"
            | "uninstall_workflow"
            | "install_workflow_package"
            | "update_workflow_package"
            | "export_workflow_package"
            | "read_workflow_config"
            | "save_workflow_config"
    )
}

pub(super) async fn dispatch_workflow_bridge_command(
    op: &str,
    args: &Value,
) -> Result<Value, String> {
    match op {
        "read_workflow_catalog" => {
            read_workflow_catalog(optional_project_text(args, "projectId", 512)?).await
        }
        "sync_first_party_workflows" => {
            sync_first_party_workflows(args.get("reinstallUninstalled").and_then(Value::as_bool))
                .await
        }
        "execute_workflow" => {
            execute_workflow(
                required_bounded(args, "workflowId", 160)?,
                optional_project_text(args, "projectId", 512)?,
                args.get("inputs").cloned(),
            )
            .await
        }
        "reconcile_workflow" => {
            reconcile_workflow(
                required_bounded(args, "workflowId", 160)?,
                required_bounded(args, "runId", 256)?,
                optional_project_text(args, "projectId", 512)?,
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
        "update_workflow_package" => {
            update_workflow_package(
                required_bounded(args, "workflowId", 160)?,
                args.get("bundle").cloned().unwrap_or(Value::Null),
                optional_project_text(args, "projectId", 512)?,
                args.get("expectedRevision").and_then(Value::as_u64),
            )
            .await
        }
        "export_workflow_package" => {
            export_workflow_package(
                required_bounded(args, "workflowId", 160)?,
                optional_project_text(args, "projectId", 512)?,
                args.get("metadata").cloned(),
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
        _ => Err("FORGE_DESKTOP_WORKFLOW_COMMAND_UNKNOWN".into()),
    }
}

pub(super) async fn uninstall_workflow(
    workflow_id: String,
    project_id: Option<String>,
    expected_revision: Option<u64>,
) -> Result<Value, String> {
    let workflow_id = workflow_id.trim().to_string();
    if !valid_workflow_policy_id(&workflow_id) {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_INVALID".into());
    }
    let mut arguments = json!({ "workflow_id": workflow_id });
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    if let Some(expected_revision) = expected_revision {
        arguments["expected_revision"] = json!(expected_revision);
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "uninstall",
            "arguments": arguments,
            "request_id": request_id("workflow-uninstall")
        }),
    )
    .await
}

pub(super) async fn install_workflow_package(
    bundle: Value,
    project_id: Option<String>,
) -> Result<Value, String> {
    if !bundle.is_object() {
        return Err("FORGE_DESKTOP_WORKFLOW_BUNDLE_INVALID".into());
    }
    let mut arguments = json!({ "bundle": bundle });
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "install_package",
            "arguments": arguments,
            "request_id": request_id("workflow-install-package")
        }),
    )
    .await
}

pub(super) async fn update_workflow_package(
    workflow_id: String,
    bundle: Value,
    project_id: Option<String>,
    expected_revision: Option<u64>,
) -> Result<Value, String> {
    let workflow_id = workflow_id.trim().to_string();
    if !valid_workflow_policy_id(&workflow_id) {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_INVALID".into());
    }
    if !bundle.is_object() {
        return Err("FORGE_DESKTOP_WORKFLOW_BUNDLE_INVALID".into());
    }
    let mut arguments = json!({
        "workflow_id": workflow_id,
        "bundle": bundle
    });
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    if let Some(expected_revision) = expected_revision {
        arguments["expected_revision"] = json!(expected_revision);
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "update_package",
            "arguments": arguments,
            "request_id": request_id("workflow-update-package")
        }),
    )
    .await
}

pub(super) async fn export_workflow_package(
    workflow_id: String,
    project_id: Option<String>,
    metadata: Option<Value>,
) -> Result<Value, String> {
    let workflow_id = workflow_id.trim().to_string();
    if !valid_workflow_policy_id(&workflow_id) {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_INVALID".into());
    }
    let mut arguments = json!({ "workflow_id": workflow_id });
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    if let Some(metadata) = metadata.filter(|v| v.is_object()) {
        arguments["metadata"] = metadata;
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "export_package",
            "arguments": arguments,
            "request_id": request_id("workflow-export-package")
        }),
    )
    .await
}

pub(super) async fn read_workflow_config(
    workflow_id: String,
    project_id: Option<String>,
) -> Result<Value, String> {
    let workflow_id = workflow_id.trim().to_string();
    if !valid_workflow_policy_id(&workflow_id) {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_INVALID".into());
    }
    let mut arguments = json!({ "workflow_id": workflow_id });
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "get_config",
            "arguments": arguments,
            "request_id": request_id("workflow-get-config")
        }),
    )
    .await
}

pub(super) async fn save_workflow_config(
    workflow_id: String,
    values: Option<Value>,
    bindings: Option<Value>,
    project_id: Option<String>,
) -> Result<Value, String> {
    let workflow_id = workflow_id.trim().to_string();
    if !valid_workflow_policy_id(&workflow_id) {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_INVALID".into());
    }
    let mut arguments = json!({ "workflow_id": workflow_id });
    if let Some(values) = values {
        if !values.is_object() {
            return Err("FORGE_DESKTOP_WORKFLOW_CONFIG_VALUES_INVALID".into());
        }
        arguments["values"] = values;
    }
    if let Some(bindings) = bindings {
        if !bindings.is_object() {
            return Err("FORGE_DESKTOP_WORKFLOW_CONFIG_BINDINGS_INVALID".into());
        }
        arguments["bindings"] = bindings;
    }
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": "save_config",
            "arguments": arguments,
            "request_id": request_id("workflow-save-config")
        }),
    )
    .await
}

pub(super) async fn set_workflow_lifecycle(
    workflow_id: String,
    action: String,
    project_id: Option<String>,
    expected_revision: Option<u64>,
) -> Result<Value, String> {
    let workflow_id = workflow_id.trim().to_string();
    if !valid_workflow_policy_id(&workflow_id) {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_INVALID".into());
    }
    if !matches!(action.as_str(), "activate" | "deactivate") {
        return Err("FORGE_DESKTOP_WORKFLOW_ACTION_UNSUPPORTED".into());
    }
    let mut arguments = json!({
        "workflow_id": workflow_id
    });
    if let Some(project_id) = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        arguments["project_id"] = Value::String(project_id);
    }
    if let Some(expected_revision) = expected_revision {
        arguments["expected_revision"] = json!(expected_revision);
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "workflow.control",
            "action": action,
            "arguments": arguments,
            "request_id": request_id("workflow-lifecycle")
        }),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::is_workflow_bridge_command;

    #[test]
    fn workflow_bridge_command_matcher_includes_sync_first_party() {
        for op in [
            "read_workflow_catalog",
            "sync_first_party_workflows",
            "execute_workflow",
            "reconcile_workflow",
            "set_workflow_lifecycle",
            "uninstall_workflow",
            "install_workflow_package",
            "update_workflow_package",
            "export_workflow_package",
            "read_workflow_config",
            "save_workflow_config",
        ] {
            assert!(is_workflow_bridge_command(op), "expected {op} to match");
        }
        assert!(!is_workflow_bridge_command("read_event_rules"));
        assert!(!is_workflow_bridge_command("unknown_workflow_op"));
    }
}
