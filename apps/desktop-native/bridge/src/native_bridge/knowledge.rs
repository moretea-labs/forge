use serde_json::{json, Value};

use super::{optional_project_text, required_bounded};

pub(super) fn knowledge_memory_address(
    scope_kind: &str,
    scope_id: &str,
    memory_id: &str,
) -> Result<String, String> {
    if !matches!(scope_kind, "project" | "workspace" | "requirement")
        || scope_id.trim().is_empty()
        || memory_id.trim().is_empty()
    {
        return Err("FORGE_NATIVE_KNOWLEDGE_FEEDBACK_INPUT_INVALID".to_string());
    }
    Ok(json!([scope_kind, scope_id, memory_id]).to_string())
}

pub(super) fn resolve_user_knowledge_repository_binding(
    scope: &str,
    args: &Value,
) -> Result<(Option<String>, Option<String>), String> {
    if scope == "project" {
        Ok((
            Some(required_bounded(args, "repoId", 256)?),
            Some(required_bounded(args, "checkoutId", 256)?),
        ))
    } else {
        Ok((None, None))
    }
}

pub(super) fn resolve_knowledge_feedback_repository_binding(
    scope_kind: &str,
    args: &Value,
) -> Result<(Option<String>, Option<String>), String> {
    if scope_kind == "workspace" {
        Ok((None, None))
    } else {
        Ok((
            optional_project_text(args, "repoId", 256)?,
            optional_project_text(args, "checkoutId", 256)?,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_scoped_knowledge_write_and_feedback_omit_repository_binding() {
        let with_repo = json!({
            "repoId": "repo_readonly_1",
            "checkoutId": "checkout_readonly_1"
        });
        assert_eq!(
            resolve_user_knowledge_repository_binding("workspace", &with_repo).unwrap(),
            (None, None)
        );
        assert_eq!(
            resolve_user_knowledge_repository_binding("project", &with_repo).unwrap(),
            (
                Some("repo_readonly_1".to_string()),
                Some("checkout_readonly_1".to_string())
            )
        );
        assert_eq!(
            resolve_knowledge_feedback_repository_binding("workspace", &with_repo).unwrap(),
            (None, None)
        );
        assert_eq!(
            resolve_knowledge_feedback_repository_binding("project", &with_repo).unwrap(),
            (
                Some("repo_readonly_1".to_string()),
                Some("checkout_readonly_1".to_string())
            )
        );
    }
}
