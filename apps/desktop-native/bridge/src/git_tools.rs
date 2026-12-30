use super::*;

pub(crate) const MAX_AGENT_GIT_DIFF_BYTES: usize = 512 * 1024;
pub(crate) const MAX_AGENT_GIT_PATHS: usize = 128;

pub(crate) fn agent_git_diff_arguments(staged: bool) -> Value {
    json!({ "max_bytes": MAX_AGENT_GIT_DIFF_BYTES, "staged": staged })
}

pub(crate) fn agent_untracked_paths(status: &Value, paths: Option<&[String]>) -> Vec<String> {
    status.get("untracked").and_then(Value::as_array).into_iter().flatten()
        .filter_map(Value::as_str)
        .filter(|path| paths.map_or(true, |scope| scope.iter().any(|candidate| candidate == path)))
        .take(100)
        .map(str::to_owned)
        .collect()
}

pub(crate) async fn read_agent_git_diff_runtime(
    repo_id: &str,
    checkout_id: Option<&str>,
    staged: bool,
    paths: Option<&[String]>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".into()); }
    validate_agent_checkout_binding(Some(repo_id), checkout_id, false)?;
    let mut arguments = agent_git_diff_arguments(staged);
    if let Some(paths) = paths {
        arguments["paths"] = json!(paths);
    }
    let mut request = json!({
        "capability_id": "repository.git",
        "action": "diff",
        "repo_id": repo_id,
        "arguments": arguments,
        "request_id": request_id("desktop-agent-git-diff")
    });
    if let Some(checkout_id) = checkout_id {
        request["checkout_id"] = Value::String(checkout_id.to_string());
    }
    let result = call_runtime_tool("capability_execute", request).await?;
    let diff = result.get("diff").cloned()
        .ok_or_else(|| "FORGE_DESKTOP_GIT_DIFF_RESULT_INVALID".to_string())?;
    if diff.get("repoId").and_then(Value::as_str) != Some(repo_id)
        || diff.get("staged").and_then(Value::as_bool) != Some(staged)
        || checkout_id.is_some_and(|expected|
            diff.get("checkoutId").and_then(Value::as_str) != Some(expected)
        ) {
        return Err("FORGE_DESKTOP_GIT_DIFF_RESULT_INVALID".into());
    }
    Ok(diff)
}

pub(crate) async fn read_agent_git_diff_for_review(
    repo_id: &str,
    checkout_id: Option<&str>,
    staged: bool,
    paths: Option<&[String]>,
) -> Result<Value, String> {
    let mut request = json!({
        "capability_id": "repository.git",
        "action": "status",
        "repo_id": repo_id,
        "arguments": { "refresh": true },
        "request_id": request_id("desktop-agent-git-status")
    });
    if let Some(checkout_id) = checkout_id {
        request["checkout_id"] = Value::String(checkout_id.to_string());
    }
    let (mut diff, result) = tokio::try_join!(
        read_agent_git_diff_runtime(repo_id, checkout_id, staged, paths),
        call_runtime_tool("capability_execute", request)
    )?;
    let status = result.get("status")
        .ok_or_else(|| "FORGE_DESKTOP_GIT_STATUS_RESULT_INVALID".to_string())?;
    if status.get("repoId").and_then(Value::as_str) != Some(repo_id)
        || checkout_id.is_some_and(|expected|
            status.get("checkoutId").and_then(Value::as_str) != Some(expected)
        )
        || status.get("head").and_then(Value::as_str) != diff.get("head").and_then(Value::as_str)
        || status.get("branch").and_then(Value::as_str) != diff.get("branch").and_then(Value::as_str)
    {
        return Err("FORGE_DESKTOP_GIT_STATUS_RESULT_INVALID".into());
    }
    let untracked = agent_untracked_paths(status, paths);
    diff.as_object_mut()
        .ok_or_else(|| "FORGE_DESKTOP_GIT_DIFF_RESULT_INVALID".to_string())?
        .insert("untracked".to_string(), json!(untracked));
    Ok(diff)
}

#[tauri::command]
pub(crate) async fn read_agent_git_diff(
    repo_id: String, checkout_id: Option<String>, staged: Option<bool>,
) -> Result<Value, String> {
    read_agent_git_diff_for_review(
        &repo_id, checkout_id.as_deref(), staged.unwrap_or(false), None
    ).await
}

pub(crate) fn reviewed_commit_scope_matches(
    diff: &Value, paths: &[String], expected_patch: &str,
    expected_head: &str, expected_branch: &str, checkout_id: &str, staged: bool,
) -> bool {
    !expected_patch.is_empty() && expected_patch.len() <= MAX_AGENT_GIT_DIFF_BYTES
        && diff.get("truncated").and_then(Value::as_bool) == Some(false)
        && diff.get("patch").and_then(Value::as_str) == Some(expected_patch)
        && diff.get("head").and_then(Value::as_str) == Some(expected_head)
        && diff.get("branch").and_then(Value::as_str) == Some(expected_branch)
        && diff.get("checkoutId").and_then(Value::as_str) == Some(checkout_id)
        && diff.get("staged").and_then(Value::as_bool) == Some(staged)
        && diff.get("nameOnly").and_then(Value::as_array)
            .is_some_and(|names| paths.iter().all(|path| names.iter().any(|entry| entry.as_str() == Some(path))))
}

pub(crate) fn native_reviewed_paths_valid(paths: &[String]) -> bool {
    !paths.is_empty() && paths.len() <= MAX_AGENT_GIT_PATHS && paths.iter().all(|path| {
        !path.is_empty() && path.len() <= 1024 && !path.starts_with('/')
            && !path.contains('\0') && !path.split('/').any(|part| part == ".." || part == ".")
    })
}

pub(crate) fn native_commit_paths_valid(paths: &[String], message: &str) -> bool {
    native_reviewed_paths_valid(paths) && !message.trim().is_empty()
        && message.len() <= 500 && !message.contains('\0')
}

pub(crate) fn reviewed_commit_head(result: &Value, checkout_id: &str) -> Option<String> {
    if result.get("checkoutId").and_then(Value::as_str) != Some(checkout_id)
        || result.get("error").is_some()
        || result.pointer("/commit/ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    result.pointer("/commit/after/head").and_then(Value::as_str)
        .filter(|value| !value.is_empty()).map(str::to_owned)
}

pub(crate) async fn commit_reviewed_agent_git_files(
    repo_id: String,
    checkout_id: String,
    message: String,
    paths: Vec<String>,
    staged: bool,
    expected_patch: String,
    expected_head: String,
    expected_branch: String,
) -> Result<Value, String> {
    validate_agent_checkout_binding(Some(&repo_id), Some(&checkout_id), true)?;
    if !native_commit_paths_valid(&paths, &message) {
        return Err("FORGE_DESKTOP_GIT_COMMIT_INPUT_INVALID".into());
    }
    if expected_head.is_empty() || expected_branch.is_empty()
        || expected_patch.is_empty() || expected_patch.len() > MAX_AGENT_GIT_DIFF_BYTES {
        return Err("FORGE_DESKTOP_GIT_COMMIT_REVIEW_REQUIRED".into());
    }

    if staged {
        // Staged-index selective commit only commits the reviewed staged index entries
        // for `paths` via `staged_only: true`, preserving any unstaged working-tree edits.
        let current = read_agent_git_diff_runtime(&repo_id, Some(&checkout_id), true, Some(&paths)).await?;
        if !reviewed_commit_scope_matches(
            &current, &paths, &expected_patch, &expected_head, &expected_branch, &checkout_id, true,
        ) {
            return Err("FORGE_DESKTOP_GIT_COMMIT_REVIEW_STALE".into());
        }
    } else {
        // Working-tree selected-path commit stages working-tree content; reject opposite
        // staged index diffs on the exact same paths so review scope stays unambiguous.
        let (current, opposite) = tokio::try_join!(
            read_agent_git_diff_runtime(&repo_id, Some(&checkout_id), false, Some(&paths)),
            read_agent_git_diff_runtime(&repo_id, Some(&checkout_id), true, Some(&paths))
        )?;
        if !reviewed_commit_scope_matches(
            &current, &paths, &expected_patch, &expected_head, &expected_branch, &checkout_id, false,
        ) {
            return Err("FORGE_DESKTOP_GIT_COMMIT_REVIEW_STALE".into());
        }
        if opposite.get("truncated").and_then(Value::as_bool) != Some(false)
            || opposite.get("head").and_then(Value::as_str) != Some(expected_head.as_str())
            || opposite.get("branch").and_then(Value::as_str) != Some(expected_branch.as_str())
            || opposite.get("nameOnly").and_then(Value::as_array).is_none_or(|names| !names.is_empty()) {
            return Err("FORGE_DESKTOP_GIT_COMMIT_MIXED_CHANGES_REVIEW_REQUIRED".into());
        }
    }

    let mut commit_args = json!({ "paths": paths, "message": message.trim() });
    if staged {
        commit_args["staged_only"] = Value::Bool(true);
    }
    let result = call_runtime_tool("capability_execute", json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "capability_id": "repository.git",
        "action": "commit_paths",
        "arguments": commit_args,
        "request_id": request_id("desktop-reviewed-git-commit")
    })).await?;
    let head = reviewed_commit_head(&result, &checkout_id)
        .ok_or("FORGE_DESKTOP_GIT_COMMIT_UNCONFIRMED_RECONCILE")?;
    Ok(json!({
        "committed": true,
        "head": head,
        "branch": result.pointer("/commit/after/branch").cloned().unwrap_or(Value::Null),
        "checkoutId": checkout_id
    }))
}

pub(crate) async fn restore_reviewed_agent_git_files(
    repo_id: String,
    checkout_id: String,
    paths: Vec<String>,
    expected_patch: String,
    expected_head: String,
    expected_branch: String,
) -> Result<Value, String> {
    validate_agent_checkout_binding(Some(&repo_id), Some(&checkout_id), true)?;
    if !native_reviewed_paths_valid(&paths) {
        return Err("FORGE_DESKTOP_GIT_RESTORE_INPUT_INVALID".into());
    }
    if expected_head.is_empty() || expected_branch.is_empty()
        || expected_patch.is_empty() || expected_patch.len() > MAX_AGENT_GIT_DIFF_BYTES {
        return Err("FORGE_DESKTOP_GIT_RESTORE_REVIEW_REQUIRED".into());
    }

    let result = call_runtime_tool("capability_execute", json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "capability_id": "repository.git",
        "action": "restore_paths",
        "arguments": {
            "paths": paths,
            "expected_head": expected_head,
            "expected_branch": expected_branch,
            "expected_patch": expected_patch,
            "confirm_authorization": true
        },
        "request_id": request_id("desktop-reviewed-git-restore")
    })).await?;
    if result.get("checkoutId").and_then(Value::as_str) != Some(checkout_id.as_str())
        || result.get("error").is_some()
        || result.pointer("/execution/ok").and_then(Value::as_bool) != Some(true) {
        return Err("FORGE_DESKTOP_GIT_RESTORE_UNCONFIRMED".into());
    }
    Ok(json!({"restored":true,"checkoutId":checkout_id}))
}

pub(crate) async fn stage_reviewed_agent_git_files(
    repo_id: String,
    checkout_id: String,
    paths: Vec<String>,
) -> Result<Value, String> {
    validate_agent_checkout_binding(Some(&repo_id), Some(&checkout_id), true)?;
    if !native_reviewed_paths_valid(&paths) {
        return Err("FORGE_DESKTOP_GIT_STAGE_INPUT_INVALID".into());
    }
    let result = call_runtime_tool("capability_execute", json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "capability_id": "repository.git",
        "action": "stage_paths",
        "arguments": { "paths": paths },
        "request_id": request_id("desktop-reviewed-git-stage")
    })).await?;
    if result.get("checkoutId").and_then(Value::as_str) != Some(checkout_id.as_str())
        || result.get("error").is_some()
        || result.pointer("/execution/ok").and_then(Value::as_bool) != Some(true) {
        return Err("FORGE_DESKTOP_GIT_STAGE_UNCONFIRMED".into());
    }
    Ok(json!({ "staged": true, "paths": paths, "checkoutId": checkout_id }))
}

pub(crate) async fn unstage_reviewed_agent_git_files(
    repo_id: String,
    checkout_id: String,
    paths: Vec<String>,
) -> Result<Value, String> {
    validate_agent_checkout_binding(Some(&repo_id), Some(&checkout_id), true)?;
    if !native_reviewed_paths_valid(&paths) {
        return Err("FORGE_DESKTOP_GIT_UNSTAGE_INPUT_INVALID".into());
    }
    let result = call_runtime_tool("capability_execute", json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "capability_id": "repository.git",
        "action": "unstage_paths",
        "arguments": { "paths": paths },
        "request_id": request_id("desktop-reviewed-git-unstage")
    })).await?;
    if result.get("checkoutId").and_then(Value::as_str) != Some(checkout_id.as_str())
        || result.get("error").is_some()
        || result.pointer("/execution/ok").and_then(Value::as_bool) != Some(true) {
        return Err("FORGE_DESKTOP_GIT_UNSTAGE_UNCONFIRMED".into());
    }
    Ok(json!({ "unstaged": true, "paths": paths, "checkoutId": checkout_id }))
}

pub(crate) async fn dispatch_native_git_bridge_command(
    method: &str,
    args: &Value,
) -> Option<Result<Value, String>> {
    fn req_str(args: &Value, key: &str) -> Result<String, String> {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| format!("FORGE_NATIVE_BRIDGE_{}_REQUIRED", key))
    }
    fn req_bounded(args: &Value, key: &str, max_len: usize) -> Result<String, String> {
        let value = args.get(key)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| format!("FORGE_NATIVE_BRIDGE_{}_REQUIRED", key))?;
        if value.len() > max_len {
            return Err(format!("FORGE_NATIVE_BRIDGE_{}_TOO_LARGE", key));
        }
        Ok(value)
    }
    fn req_paths(args: &Value, key: &str, max_items: usize) -> Result<Vec<String>, String> {
        let items = args.get(key).and_then(Value::as_array)
            .ok_or_else(|| format!("FORGE_NATIVE_BRIDGE_{}_REQUIRED", key))?;
        if items.is_empty() || items.len() > max_items {
            return Err(format!("FORGE_NATIVE_BRIDGE_{}_INVALID", key));
        }
        items.iter().map(|v| {
            v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
                .ok_or_else(|| format!("FORGE_NATIVE_BRIDGE_{}_INVALID", key))
        }).collect()
    }
    match method {
        "read_agent_git_diff" => Some(async {
            let repo_id = req_str(args, "repoId")?;
            let checkout_id = req_str(args, "checkoutId")?;
            let paths = if args.get("paths").is_some() {
                Some(req_paths(args, "paths", MAX_AGENT_GIT_PATHS)?)
            } else {
                None
            };
            read_agent_git_diff_for_review(
                &repo_id,
                Some(&checkout_id),
                args.get("staged").and_then(Value::as_bool).unwrap_or(false),
                paths.as_deref(),
            ).await
        }.await),
        "stage_agent_git_files" => Some(async {
            stage_reviewed_agent_git_files(
                req_str(args, "repoId")?,
                req_str(args, "checkoutId")?,
                req_paths(args, "paths", MAX_AGENT_GIT_PATHS)?,
            ).await
        }.await),
        "unstage_agent_git_files" => Some(async {
            unstage_reviewed_agent_git_files(
                req_str(args, "repoId")?,
                req_str(args, "checkoutId")?,
                req_paths(args, "paths", MAX_AGENT_GIT_PATHS)?,
            ).await
        }.await),
        "commit_agent_git_files" => Some(async {
            commit_reviewed_agent_git_files(
                req_str(args, "repoId")?,
                req_str(args, "checkoutId")?,
                req_str(args, "message")?,
                req_paths(args, "paths", MAX_AGENT_GIT_PATHS)?,
                args.get("staged").and_then(Value::as_bool).unwrap_or(false),
                req_bounded(args, "expectedPatch", MAX_AGENT_GIT_DIFF_BYTES)?,
                req_str(args, "expectedHead")?,
                req_str(args, "expectedBranch")?,
            ).await
        }.await),
        "restore_agent_git_files" => Some(async {
            restore_reviewed_agent_git_files(
                req_str(args, "repoId")?,
                req_str(args, "checkoutId")?,
                req_paths(args, "paths", MAX_AGENT_GIT_PATHS)?,
                req_bounded(args, "expectedPatch", MAX_AGENT_GIT_DIFF_BYTES)?,
                req_str(args, "expectedHead")?,
                req_str(args, "expectedBranch")?,
            ).await
        }.await),
        _ => None,
    }
}

#[tauri::command]
pub(crate) async fn commit_agent_git_files(
    repo_id: String, checkout_id: String,
    message: String, paths: Vec<String>, staged: bool, expected_patch: String,
    expected_head: String, expected_branch: String, conversation_id: String,
) -> Result<Value, String> {
    drop(conversation_id);
    commit_reviewed_agent_git_files(
        repo_id, checkout_id, message, paths, staged,
        expected_patch, expected_head, expected_branch,
    ).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_diff_limits_lifted_to_512kb_and_128_paths() {
        assert_eq!(MAX_AGENT_GIT_DIFF_BYTES, 512 * 1024);
        assert_eq!(MAX_AGENT_GIT_PATHS, 128);

        let args = agent_git_diff_arguments(true, &["src/a.rs".to_string()]);
        assert_eq!(args["max_bytes"], serde_json::json!(512 * 1024));
        assert_eq!(args["staged"], serde_json::json!(true));
    }

    #[test]
    fn native_reviewed_paths_valid_supports_up_to_128_paths() {
        let paths_64: Vec<String> = (0..64).map(|i| format!("src/file_{i}.swift")).collect();
        assert!(native_reviewed_paths_valid(&paths_64));

        let paths_129: Vec<String> = (0..129).map(|i| format!("src/file_{i}.swift")).collect();
        assert!(!native_reviewed_paths_valid(&paths_129));
        assert!(!native_reviewed_paths_valid(&[]));
        assert!(!native_reviewed_paths_valid(&["../escape.swift".to_string()]));
    }
}
