//! Offline viewer projection. Keep the same UTF-16 page boundaries as the
//! daemon so a reader can continue after a change in connectivity.
use crate::{Error, Result};
use serde_json::{Value, json};
use std::borrow::Cow;

const CHUNK: usize = 32 * 1024;

fn part(text: &str, index: u32) -> Result<(&str, usize)> {
    let start = index as usize * CHUNK;
    let mut units = 0;
    let mut from = None;
    let mut to = None;
    for (byte, c) in text.char_indices() {
        units += c.len_utf16();
        if units > start && from.is_none() {
            from = Some(byte);
        }
        if units > start + CHUNK && to.is_none() {
            to = Some(byte);
        }
    }
    let count = units.div_ceil(CHUNK).max(1);
    if index as usize >= count {
        return Err(Error::Invalid("history content page out of range"));
    }
    Ok((&text[from.unwrap_or(0)..to.unwrap_or(text.len())], count))
}

fn body(value: &Value) -> Cow<'_, str> {
    if let Some(text) = value
        .as_array()
        .filter(|a| a.len() == 1)
        .and_then(|a| a[0].get("text"))
        .and_then(Value::as_str)
    {
        return Cow::Borrowed(text);
    }
    if value["type"] == "text"
        && let Some(text) = value["text"].as_str()
    {
        return Cow::Borrowed(text);
    }
    Cow::Owned(value.to_string())
}

pub(super) fn project(event: &mut Value, index: u32) -> Result<()> {
    if event.to_string().encode_utf16().count() <= CHUNK * 2 {
        return Ok(());
    }
    let payload = &event["payload"];
    let update = &payload["update"];
    let kind = event["kind"].as_str().unwrap_or_default();
    let activity = update["sessionUpdate"].as_str().unwrap_or_default();
    let mut output = match kind {
        "input" if payload["content"].is_array() => {
            let text = body(&payload["content"]);
            let (text, count) = part(&text, index)?;
            let mut entry = event.clone();
            entry["payload"]["content"] = json!([{"type":"text","text":text}]);
            entry["historyPart"] = json!({"index":index,"count":count});
            Some(entry)
        }
        "acp"
            if matches!(
                activity,
                "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk"
            ) =>
        {
            let text = body(&update["content"]);
            let (text, count) = part(&text, index)?;
            let mut entry = event.clone();
            entry["payload"]["update"]["content"] = json!({"type":"text","text":text});
            entry["historyPart"] = json!({"index":index,"count":count});
            Some(entry)
        }
        "command" => {
            let mut entry = event.clone();
            entry["payload"]["params"] = json!({});
            Some(entry)
        }
        _ => None,
    };
    if let Some(entry) = output
        .take()
        .filter(|entry| entry.to_string().encode_utf16().count() <= CHUNK * 8)
    {
        *event = entry;
        return Ok(());
    }
    let is_tool = kind == "acp" && matches!(activity, "tool_call" | "tool_call_update");
    let text = if is_tool {
        let blocks = update["content"].as_array();
        if update["rawInput"].is_null()
            && update["rawOutput"].is_null()
            && let Some(parts) = blocks.filter(|a| a.len() == 1)
            && parts[0]["type"] == "content"
            && parts[0]["content"]["type"] == "text"
        {
            body(&parts[0]["content"])
        } else if blocks.is_none_or(Vec::is_empty)
            && update["rawInput"].is_null()
            && let Some(text) = update["rawOutput"].as_str()
        {
            Cow::Borrowed(text)
        } else {
            Cow::Owned(update.to_string())
        }
    } else {
        Cow::Owned(payload.to_string())
    };
    let (text, count) = part(&text, index)?;
    let tool = if is_tool {
        update
    } else {
        &payload["request"]["toolCall"]
    };
    let title = tool["title"]
        .as_str()
        .unwrap_or(kind)
        .chars()
        .take(1024)
        .collect::<String>();
    let mut item = json!({
        "toolCallId":tool["toolCallId"].as_str().map(str::to_owned).unwrap_or_else(||format!("history-{}",event["seq"].as_str().unwrap_or_default())),
        "sessionUpdate":if is_tool{activity}else{"tool_call"},
        "content":[{"type":"content","content":{"type":"text","text":text}}]
    });
    if activity != "tool_call_update" || tool["title"].is_string() {
        item["title"] = title.into();
    }
    for key in ["status", "kind"] {
        if tool[key].is_string() {
            item[key] = tool[key].clone();
        }
    }
    let mut entry = json!({
        "sessionId":event["sessionId"],"seq":event["seq"],"createdAt":event["createdAt"],"kind":"acp",
        "historyPart":{"index":index,"count":count},
        "payload":{"sessionId":payload.get("sessionId").unwrap_or(&event["sessionId"]),"update":item}
    });
    if !is_tool && kind != "acp" {
        entry["historyPart"]["requiresSnapshot"] = true.into();
    }
    if payload.pointer("/_meta/deskfleet/subagent") == Some(&Value::Bool(true)) {
        entry["payload"]["_meta"] = json!({"deskfleet":{"subagent":true}});
    }
    for key in ["turnId", "runGeneration"] {
        if let Some(value) = event.get(key) {
            entry[key] = value.clone();
        }
    }
    *event = entry;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn utf16_page_boundaries_preserve_surrogate_pairs() {
        let value = format!("{}😀z", "x".repeat(CHUNK - 1));
        assert_eq!(part(&value, 0).unwrap().0.len(), CHUNK - 1);
        assert_eq!(part(&value, 1).unwrap(), ("😀z", 2));
        assert!(part(&value, 2).is_err());
    }
}
