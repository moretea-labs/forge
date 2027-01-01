use super::*;

pub(super) fn optional_plugin_id(arguments: &Value) -> Result<Option<String>, String> {
    match arguments.get("pluginId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) if raw.trim().is_empty() => Ok(None),
        Some(_) => required_bounded(arguments, "pluginId", 64).map(Some),
    }
}

pub(super) fn project_plugin_authorizations(
    payload: &Value,
    plugin_id: Option<&str>,
) -> Result<Value, String> {
    let rows = payload
        .pointer("/result/result/authorizations")
        .or_else(|| payload.pointer("/result/authorizations"))
        .or_else(|| payload.pointer("/result/data/authorizations"))
        .or_else(|| payload.pointer("/data/authorizations"))
        .or_else(|| payload.get("authorizations"))
        .and_then(Value::as_array)
        .ok_or_else(|| "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESPONSE_INVALID".to_string())?;

    let mut authorizations = Vec::new();
    for row in rows {
        let row_plugin_id = row
            .get("pluginId")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESPONSE_INVALID".to_string()
            })?;
        if plugin_id.map_or(true, |expected| row_plugin_id == expected) {
            authorizations.push(row.clone());
        }
    }
    let truncated = payload
        .pointer("/result/result/truncated")
        .or_else(|| payload.pointer("/result/truncated"))
        .or_else(|| payload.pointer("/result/data/truncated"))
        .or_else(|| payload.pointer("/data/truncated"))
        .or_else(|| payload.get("truncated"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let total_count = authorizations.len();
    Ok(json!({
        "authorizations": authorizations,
        "totalCount": total_count,
        "truncated": truncated
    }))
}

pub(super) async fn read_plugin_authorizations(plugin_id: Option<String>) -> Result<Value, String> {
    let list_arguments = match plugin_id.as_deref() {
        Some(id) => json!({ "plugin_id": id }),
        None => json!({ "active_only": true, "limit": 100 }),
    };
    let response = call_runtime_tool(
        "plugin_action_execute",
        json!({
            "plugin_id": "plugin_management",
            "action_id": "list_capability_authorizations",
            "arguments": list_arguments,
            "request_id": request_id("plugin-authorizations-read")
        }),
    )
    .await?;

    let payload = if response
        .pointer("/result/externalized")
        .and_then(Value::as_bool)
        == Some(true)
    {
        let result = response
            .get("result")
            .ok_or_else(|| "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESULT_INVALID".to_string())?;
        let session_id = result
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESULT_INVALID".to_string())?;
        let result_ref = result
            .get("resultRef")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESULT_INVALID".to_string())?;

        let mut cursor: Option<u64> = None;
        let mut body = String::new();
        loop {
            let mut arguments = json!({
                "session_id": session_id,
                "result_ref": result_ref,
                "limit": 128,
                "request_id": request_id("plugin-authorizations-read-page")
            });
            if let Some(offset) = cursor {
                arguments["cursor"] = json!(offset);
            }
            let page = call_runtime_tool("result_read", arguments).await?;
            let chunk = page.get("items").and_then(Value::as_str).ok_or_else(|| {
                "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_PAGE_INVALID".to_string()
            })?;
            if body.len().saturating_add(chunk.len()) > PLUGIN_AUTHORIZATION_RESULT_MAX_BYTES {
                return Err("FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESULT_TOO_LARGE".to_string());
            }
            body.push_str(chunk);

            match page.get("truncated").and_then(Value::as_bool) {
                Some(false) => break,
                Some(true) => {
                    let next = page
                        .get("nextCursor")
                        .and_then(Value::as_u64)
                        .filter(|next| *next > cursor.unwrap_or(0))
                        .ok_or_else(|| {
                            "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_CURSOR_INVALID".to_string()
                        })?;
                    cursor = Some(next);
                }
                None => {
                    return Err("FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_PAGE_INVALID".to_string())
                }
            }
        }
        serde_json::from_str::<Value>(&body)
            .map_err(|_| "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESULT_INVALID".to_string())?
    } else {
        response
    };

    project_plugin_authorizations(&payload, plugin_id.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn optional_plugin_id_and_unfiltered_projection_work() {
        assert_eq!(optional_plugin_id(&json!({})).unwrap(), None);
        assert_eq!(optional_plugin_id(&json!({"pluginId": "  "})).unwrap(), None);
        assert_eq!(
            optional_plugin_id(&json!({"pluginId": "github"})).unwrap(),
            Some("github".to_string())
        );
        assert_eq!(
            optional_plugin_id(&json!({"pluginId": "p".repeat(65)})).unwrap_err(),
            "FORGE_NATIVE_BRIDGE_pluginId_TOO_LONG"
        );
        let payload = json!({
            "result": { "authorizations": [
                { "grantId": "grant-figma", "pluginId": "figma" },
                { "grantId": "grant-gmail", "pluginId": "gmail" }
            ]}
        });
        let all = project_plugin_authorizations(&payload, None).expect("all-plugin projection");
        assert_eq!(all["totalCount"], 2);
        assert_eq!(all["authorizations"][1]["grantId"], "grant-gmail");
        assert!(project_plugin_authorizations(
            &json!({ "result": { "authorizations": [{ "grantId": "missing-plugin-id" }] } }),
            None
        )
        .is_err());
    }
}
