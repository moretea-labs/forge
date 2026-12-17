use serde_json::{json, Value};

use crate::{call_runtime_tool, mcp_client::request_id};

fn optional_bounded_text(
    args: &Value,
    field: &str,
    max_len: usize,
) -> Result<Option<String>, String> {
    let Some(raw) = args.get(field) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let text = raw
        .as_str()
        .ok_or_else(|| format!("FORGE_DESKTOP_LOCAL_VAULT_{}_INVALID", field.to_uppercase()))?
        .trim()
        .to_string();
    if text.is_empty() {
        return Ok(None);
    }
    if text.len() > max_len || text.chars().any(|ch| ch.is_control()) {
        return Err(format!(
            "FORGE_DESKTOP_LOCAL_VAULT_{}_INVALID",
            field.to_uppercase()
        ));
    }
    Ok(Some(text))
}

fn required_operation(args: &Value) -> Result<String, String> {
    let op = optional_bounded_text(args, "operation", 32)?
        .ok_or_else(|| "FORGE_DESKTOP_LOCAL_VAULT_OPERATION_REQUIRED".to_string())?
        .to_lowercase();
    Ok(op)
}

pub async fn read_local_vault_state() -> Result<Value, String> {
    let (status_res, list_res) = tokio::join!(
        call_runtime_tool(
            "capability_execute",
            json!({
                "capability_id": "controller.credentials",
                "action": "status",
                "arguments": {},
                "request_id": request_id("local-vault-status")
            })
        ),
        call_runtime_tool(
            "capability_execute",
            json!({
                "capability_id": "controller.credentials",
                "action": "list_entries",
                "arguments": {},
                "request_id": request_id("local-vault-list")
            })
        )
    );
    let status = status_res?;
    let list = list_res?;
    Ok(json!({
        "localVault": status.get("localVault").cloned().unwrap_or_else(|| json!({
            "nativeOwnerAttached": false,
            "unlocked": false
        })),
        "entryCount": list
            .get("entryCount")
            .cloned()
            .or_else(|| status.get("entryCount").cloned())
            .unwrap_or_else(|| json!(0)),
        "keychainStatus": status.get("keychainStatus").cloned().unwrap_or_else(|| json!("unknown")),
        "entries": list.get("entries").cloned().unwrap_or_else(|| json!([])),
        "credentialMaterialReturned": false
    }))
}

pub async fn dispatch(operation: &str, args: &Value) -> Result<Value, String> {
    match operation {
        "read_local_vault_state" => read_local_vault_state().await,
        "local_vault_control" => control(args).await,
        _ => Err("FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED".to_string()),
    }
}

async fn control(args: &Value) -> Result<Value, String> {
    let op = required_operation(args)?;
    let action_result = match op.as_str() {
        "unlock" => {
            let mut arguments = serde_json::Map::new();
            if let Some(ttl) = args.get("ttlMinutes").and_then(Value::as_u64) {
                arguments.insert("ttl_minutes".to_string(), json!(ttl.clamp(1, 60)));
            }
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.credentials",
                    "action": "unlock",
                    "arguments": Value::Object(arguments),
                    "request_id": request_id("local-vault-unlock")
                }),
            )
            .await?
        }
        "lock" => {
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.credentials",
                    "action": "lock",
                    "arguments": {},
                    "request_id": request_id("local-vault-lock")
                }),
            )
            .await?
        }
        "upsert" => {
            let origin = optional_bounded_text(args, "origin", 500)?
                .ok_or_else(|| "FORGE_DESKTOP_LOCAL_VAULT_ORIGIN_REQUIRED".to_string())?;
            let account = optional_bounded_text(args, "account", 512)?
                .ok_or_else(|| "FORGE_DESKTOP_LOCAL_VAULT_ACCOUNT_REQUIRED".to_string())?;
            let kind = optional_bounded_text(args, "kind", 32)?
                .map(|value| value.to_lowercase())
                .unwrap_or_else(|| "password".to_string());
            if !matches!(kind.as_str(), "password" | "totp_seed" | "api_token") {
                return Err("FORGE_DESKTOP_LOCAL_VAULT_KIND_INVALID".to_string());
            }
            let secret = args
                .get("secret")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "FORGE_DESKTOP_LOCAL_VAULT_SECRET_REQUIRED".to_string())?;
            if secret.len() > 8192 {
                return Err("FORGE_DESKTOP_LOCAL_VAULT_SECRET_TOO_LONG".to_string());
            }
            let authorize = args
                .get("authorize")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.credentials",
                    "action": "enroll",
                    "arguments": {
                        "source": "direct",
                        "origin": origin,
                        "account": account,
                        "kind": kind,
                        "value": secret,
                        "authorize": authorize
                    },
                    "request_id": request_id("local-vault-upsert")
                }),
            )
            .await?
        }
        "delete" => {
            let entry_id = optional_bounded_text(args, "id", 96)?
                .ok_or_else(|| "FORGE_DESKTOP_LOCAL_VAULT_ID_REQUIRED".to_string())?;
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.credentials",
                    "action": "delete_entry",
                    "arguments": { "id": entry_id },
                    "request_id": request_id("local-vault-delete")
                }),
            )
            .await?
        }
        _ => return Err("FORGE_DESKTOP_LOCAL_VAULT_OPERATION_INVALID".to_string()),
    };

    let mut state = read_local_vault_state().await?;
    if let Some(map) = state.as_object_mut() {
        map.insert("operation".to_string(), json!(op));
        if let Some(updated) = action_result.get("updated").cloned() {
            map.insert("updated".to_string(), updated);
        }
        if let Some(authorized) = action_result.get("authorized").cloned() {
            map.insert("authorized".to_string(), authorized);
        }
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_vault_control_validates_required_fields_before_runtime_call() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let bad_op = rt.block_on(dispatch(
            "local_vault_control",
            &json!({ "operation": "unknown" }),
        ));
        assert_eq!(
            bad_op.unwrap_err(),
            "FORGE_DESKTOP_LOCAL_VAULT_OPERATION_INVALID"
        );

        let missing_origin = rt.block_on(dispatch(
            "local_vault_control",
            &json!({ "operation": "upsert", "account": "u@example.com", "secret": "s" }),
        ));
        assert_eq!(
            missing_origin.unwrap_err(),
            "FORGE_DESKTOP_LOCAL_VAULT_ORIGIN_REQUIRED"
        );

        let bad_kind = rt.block_on(dispatch(
            "local_vault_control",
            &json!({
                "operation": "upsert",
                "origin": "https://example.com",
                "account": "u@example.com",
                "kind": "ssh_key",
                "secret": "s"
            }),
        ));
        assert_eq!(
            bad_kind.unwrap_err(),
            "FORGE_DESKTOP_LOCAL_VAULT_KIND_INVALID"
        );

        let missing_id = rt.block_on(dispatch(
            "local_vault_control",
            &json!({ "operation": "delete" }),
        ));
        assert_eq!(
            missing_id.unwrap_err(),
            "FORGE_DESKTOP_LOCAL_VAULT_ID_REQUIRED"
        );
    }
}
