//! Offline viewer projection. Keep the same UTF-16 page boundaries as the
//! daemon so a reader can continue after a change in connectivity.
use crate::{Error, Result};
use serde_json::{Value, json};
use std::borrow::Cow;

const CHUNK: usize = 32 * 1024;

// Object order cannot affect size. Avoid sorting or materializing an entire
// event just to decide whether it needs paging.
fn json_units(value: &Value) -> usize {
    fn string_units(text: &str) -> usize {
        2 + text
            .chars()
            .map(|c| match c {
                '"' | '\\' | '\x08' | '\t' | '\n' | '\x0c' | '\r' => 2,
                '\x00'..='\x1f' => 6,
                _ => c.len_utf16(),
            })
            .sum::<usize>()
    }
    match value {
        Value::Null | Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::String(text) => string_units(text),
        Value::Number(n) => dragonbox_ecma::Buffer::new()
            .format_finite(n.as_f64().expect("finite JSON number"))
            .len(),
        Value::Array(items) => {
            2 + items.len().saturating_sub(1) + items.iter().map(json_units).sum::<usize>()
        }
        Value::Object(fields) => {
            2 + fields.len().saturating_sub(1)
                + fields
                    .iter()
                    .map(|(key, item)| string_units(key) + 1 + json_units(item))
                    .sum::<usize>()
        }
    }
}

// JSONB loses insertion order and rewrites numbers. Match bodyJson in
// agent-history-content.ts, including non-BMP keys and exponent formatting.
fn body_json(value: &Value) -> String {
    fn write(out: &mut Vec<u8>, value: &Value) {
        match value {
            Value::Object(fields) => {
                let mut fields: Vec<_> = fields.iter().collect();
                fields.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                out.push(b'{');
                for (i, (key, item)) in fields.into_iter().enumerate() {
                    if i > 0 {
                        out.push(b',');
                    }
                    serde_json::to_writer(&mut *out, key).expect("serialize JSON key to memory");
                    out.push(b':');
                    write(out, item);
                }
                out.push(b'}');
            }
            Value::Array(items) => {
                out.push(b'[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(b',');
                    }
                    write(out, item);
                }
                out.push(b']');
            }
            Value::Number(n) => {
                let number = n.as_f64().expect("finite JSON number");
                out.extend_from_slice(
                    dragonbox_ecma::Buffer::new()
                        .format_finite(number)
                        .as_bytes(),
                );
            }
            _ => serde_json::to_writer(out, value).expect("serialize JSON scalar to memory"),
        }
    }
    let mut out = Vec::new();
    write(&mut out, value);
    String::from_utf8(out).expect("JSON is UTF-8")
}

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

fn tool_title(text: &str) -> &str {
    let mut units = 0;
    for (byte, c) in text.char_indices() {
        units += c.len_utf16();
        if units > 1024 {
            return &text[..byte];
        }
    }
    text
}

fn body(value: &Value) -> Cow<'_, str> {
    if let Some(text) = value
        .as_array()
        .filter(|a| a.len() == 1 && a[0]["type"] == "text")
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
    Cow::Owned(body_json(value))
}

fn project_content(event: &mut Value, index: u32) -> Result<bool> {
    let (path, empty) = match event["kind"].as_str() {
        Some("input") if event["payload"]["content"].is_array() => {
            ("/payload/content", json!([{"type":"text","text":""}]))
        }
        Some("acp")
            if matches!(
                event["payload"]["update"]["sessionUpdate"].as_str(),
                Some("agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk")
            ) =>
        {
            ("/payload/update/content", json!({"type":"text","text":""}))
        }
        _ => return Ok(false),
    };
    let Some(slot) = event.pointer_mut(path) else {
        return Ok(false);
    };
    let content = std::mem::replace(slot, empty);
    // Choose a stable representation for every page before slicing. Reserve
    // six units per escaped character plus 64 for historyPart, as in the daemon.
    if json_units(event) + 64 > CHUNK * 2 {
        *event.pointer_mut(path).unwrap() = content;
        return Ok(false);
    }
    let text = body(&content);
    let (text, count) = part(&text, index)?;
    let slot = event.pointer_mut(path).unwrap();
    if slot.is_array() {
        slot[0]["text"] = text.into();
    } else {
        slot["text"] = text.into();
    }
    event["historyPart"] = json!({"index":index,"count":count});
    Ok(true)
}

pub(super) fn project(event: &mut Value, index: u32) -> Result<()> {
    if json_units(event) <= CHUNK * 2 || project_content(event, index)? {
        return Ok(());
    }
    if event["kind"] == "command" {
        let params = std::mem::replace(&mut event["payload"]["params"], json!({}));
        if json_units(event) <= CHUNK * 8 {
            return Ok(());
        }
        event["payload"]["params"] = params;
    }
    let payload = &event["payload"];
    let update = &payload["update"];
    let kind = event["kind"].as_str().unwrap_or_default();
    let activity = update["sessionUpdate"].as_str().unwrap_or_default();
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
            Cow::Owned(body_json(update))
        }
    } else {
        Cow::Owned(body_json(payload))
    };
    let (text, count) = part(&text, index)?;
    // Permission records wrap the original provider notification in request.
    let notification = match kind {
        "acp" => payload,
        "permission" => &payload["request"],
        _ => &Value::Null,
    };
    let tool = if is_tool {
        update
    } else {
        &notification["toolCall"]
    };
    let mut item = json!({
        "toolCallId":tool["toolCallId"].as_str().map(str::to_owned).unwrap_or_else(||format!("history-{}",event["seq"].as_str().unwrap_or_default())),
        "sessionUpdate":if is_tool{activity}else{"tool_call"},
        "content":[{"type":"content","content":{"type":"text","text":text}}]
    });
    if let Some(title) = tool["title"].as_str() {
        item["title"] = tool_title(title).into();
    } else if activity != "tool_call_update" {
        let title = update["sessionUpdate"].as_str().unwrap_or(kind);
        item["title"] = tool_title(title).into();
    }
    for key in ["status", "kind"] {
        if is_tool && tool[key].is_string() {
            item[key] = tool[key].clone();
        }
    }
    let mut entry = json!({
        "sessionId":event["sessionId"],"seq":event["seq"],"createdAt":event["createdAt"],"kind":"acp",
        "historyPart":{"index":index,"count":count},
        "payload":{"sessionId":notification.get("sessionId").unwrap_or(&event["sessionId"]),"update":item}
    });
    if !is_tool && kind != "acp" {
        entry["historyPart"]["requiresSnapshot"] = true.into();
    }
    if notification.pointer("/_meta/deskfleet/subagent") == Some(&Value::Bool(true)) {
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
    fn size_check_counts_the_same_units_as_the_page_text() {
        let value = json!({"x\n": [null, true, false, -0.0, 0.000001, 1e21, "😀\"\\\x08\t\n\x0c\r\x00\x1f", {}, []]});
        assert_eq!(json_units(&value), body_json(&value).encode_utf16().count());
    }

    #[test]
    fn utf16_page_boundaries_preserve_surrogate_pairs() {
        let value = format!("{}😀z", "x".repeat(CHUNK - 1));
        assert_eq!(part(&value, 0).unwrap().0.len(), CHUNK - 1);
        assert_eq!(part(&value, 1).unwrap(), ("😀z", 2));
        assert!(part(&value, 2).is_err());
    }
}
