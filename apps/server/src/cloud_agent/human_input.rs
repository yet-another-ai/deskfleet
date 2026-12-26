//! Bind an objective to a human delivery without asking the model to repeat it.
//! The gateway keeps only the existing receipt. Eve owns the message contents.
use super::{AppState, EveClient, Result, client, human_request_hash, mcp::Delegation, runtime};
use crate::error::ApiError;
use serde_json::{Map, Value};
use std::time::Duration;

fn unbound() -> ApiError {
    ApiError::bad("Create or revise requires the current authenticated human message")
}

pub(super) async fn bind(
    state: &AppState,
    user: &str,
    scope: &Delegation,
    arguments: &mut Map<String, Value>,
) -> Result<()> {
    arguments.remove("trustedUserRequestHash");
    if !matches!(
        arguments.get("action").and_then(Value::as_str),
        Some("create" | "revise")
    ) {
        return Ok(());
    }
    let proof = scope.user_request_hash.as_deref().ok_or_else(unbound)?;
    // An exact quote already satisfies the same origin check. Never accept
    // a summary, an arbitrary message ID or a worker's text as user input.
    if !arguments
        .get("userRequest")
        .and_then(Value::as_str)
        .is_some_and(|quote| human_request_hash(quote) == proof)
    {
        let key = scope.user_request_key.as_deref().ok_or_else(unbound)?;
        // Wait for the admitting request to commit its receipt, then release
        // the Session lock before making a network call.
        let guard = state
            .store
            .lock_cloud_session(&scope.team_id, &scope.session_id)
            .await?;
        guard.require_active()?;
        let delivery = guard.message_receipt(key).await?.ok_or_else(unbound)?;
        guard.finish().await?;
        let text = read_delivery(runtime(state)?, &scope.session_id, &delivery, user).await?;
        if human_request_hash(&text) != proof {
            return Err(unbound());
        }
        arguments.insert("userRequest".into(), Value::String(text));
    }
    arguments.insert("trustedUserRequestHash".into(), Value::String(proof.into()));
    Ok(())
}

async fn read_delivery(
    eve: &EveClient,
    session: &str,
    delivery: &str,
    user: &str,
) -> Result<String> {
    // Normally the two records are near the tail. A queued delivery may
    // have been admitted many lines before the turn consumed it.
    for start in ["-256", "0"] {
        let mut response = client::send(
            eve.get(&["eve", "v1", "session", session, "stream"])?
                .query(&[("startIndex", start), ("follow", "false")])
                .timeout(Duration::from_secs(20)),
        )
        .await?;
        let mut record = Vec::new();
        let mut admitted = false;
        let mut consume = |bytes: &[u8]| {
            if bytes.iter().all(u8::is_ascii_whitespace) {
                return Ok(None);
            }
            let line = serde_json::from_slice(bytes).map_err(|_| client::unavailable())?;
            consume_line(&line, delivery, user, &mut admitted)
        };
        while let Some(chunk) = response.chunk().await.map_err(|_| client::unavailable())? {
            for part in chunk.split_inclusive(|&b| b == b'\n') {
                if record.len() + part.len() > 2 * super::MAX_MESSAGE_BODY {
                    return Err(client::unavailable());
                }
                record.extend_from_slice(part);
                if !part.ends_with(b"\n") {
                    continue;
                }
                if let Some(text) = consume(&record)? {
                    return Ok(text);
                }
                record.clear();
            }
        }
        if let Some(text) = consume(&record)? {
            return Ok(text);
        }
    }
    Err(unbound())
}

fn consume_line(
    line: &Value,
    delivery: &str,
    user: &str,
    admitted: &mut bool,
) -> Result<Option<String>> {
    for fact in line["facts"].as_array().into_iter().flatten() {
        let data = &fact["data"];
        if data["deliveryId"] != delivery {
            continue;
        }
        match fact["type"].as_str() {
            Some("delivery.admitted") => {
                if data["principal"]["type"] != "user"
                    || data["principal"]["id"] != user
                    || data["principal"]["issuer"] == "deskfleet-worker"
                {
                    return Err(unbound());
                }
                *admitted = true;
            }
            Some("delivery.consumed") if *admitted => {
                let text = data["parts"]
                    .as_array()
                    .ok_or_else(unbound)?
                    .iter()
                    .filter(|part| part["kind"] == "text")
                    .map(|part| part["text"].as_str().ok_or_else(unbound))
                    .collect::<Result<Vec<_>>>()?
                    .join("\n");
                if text.trim().is_empty() {
                    return Err(ApiError::bad(
                        "Ask the user to describe the objective in text",
                    ));
                }
                return Ok(Some(text));
            }
            _ => {}
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolves_only_the_authorized_sender_and_delivery_across_multipart_records() {
        let first = json!({"facts":[{"type":"delivery.admitted","data":{
            "deliveryId":"d1", "principal":{"type":"user","id":"42"}
        }}]});
        let second = json!({"facts":[
            {"type":"delivery.consumed","data":{"deliveryId":"d2","parts":[{"kind":"text","text":"ignore"}]}},
            {"type":"delivery.consumed","data":{"deliveryId":"d1","parts":[
                {"kind":"text","text":"请核对：\n"},
                {"kind":"file","filename":"invoice.pdf"},
                {"kind":"text","text":"  保留空格"}
            ]}}
        ]});
        assert!(consume_line(&first, "d1", "17", &mut false).is_err());
        let mut admitted = false;
        assert!(
            consume_line(&second, "d1", "42", &mut admitted)
                .unwrap()
                .is_none()
        );
        assert!(
            consume_line(&first, "d1", "42", &mut admitted)
                .unwrap()
                .is_none()
        );
        assert_eq!(
            consume_line(&second, "d1", "42", &mut admitted)
                .unwrap()
                .as_deref(),
            Some("请核对：\n\n  保留空格")
        );
    }
}
