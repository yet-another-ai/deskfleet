//! Scripted Chat Completions stream for the real Eve instance in the image test.
use super::*;

const DISCOVER: &str = "deskfleet__deskfleet_remote_machines";
const DISPATCH: &str = "deskfleet__deskfleet_remote_session_create";
pub(super) const DISPATCH_ID: &str = "be27452c-48cc-4322-b8fa-812e290a2143";
pub(super) const WORKER_FINDING: &str = "Journal evidence records fixture revision A14.";
pub(super) const WORKER_DELIVERED: &str =
    "The original conversation resumed and verified revision A14.";
pub(super) const COMPLETED: &str = "The smoke worker accepted the task.";
pub(super) const FOLLOW_UP: &str = "Send the follow-up to the same worker.";
pub(super) const CONTINUED: &str = "The worker accepted the follow-up.";
pub(super) const AFTER_REPORT: &str = "Ask my original worker to check A14 again.";
pub(super) const CHECK_AGAIN: &str = "Recheck revision A14.";
pub(super) const RECHECKED: &str = "The original worker accepted the verification request.";
pub(super) const RECHECK_INPUT: &str = "recheck-fixture-input";
pub(super) const PLAN: &str = "Plan the fixture review. Keep it read-only.";
pub(super) const PLANNED: &str = "Review planned and preference saved.";
const NOTE: &str = "Prefer bullet points for fixture summaries.";
const OBJECTIVE: &str = "efa92a9b-a071-4fbf-a216-c2eaf3b52d0c";

pub(super) async fn chat(body: web::Json<Value>, machine_id: web::Data<String>) -> HttpResponse {
    let messages = body["messages"].as_array().unwrap();
    let user = messages
        .iter()
        .rev()
        .find(|m| m["role"] == "user")
        .map(|m| m["content"].to_string())
        .unwrap_or_default();
    let follow_up = messages
        .iter()
        .any(|m| m["role"] == "user" && m["content"].to_string().contains(FOLLOW_UP));
    let result = messages
        .iter()
        .rev()
        .find(|item| item["role"] == "tool")
        .map(|item| item["content"].to_string());
    let (delta, reason) = match result {
        result if user.contains(PLAN) => plan(result, machine_id.get_ref()),
        _ if user.contains(AFTER_REPORT) => {
            // An older tool reply in this shared conversation belongs to a
            // different member. Only the current turn may choose the task.
            let latest = messages
                .iter()
                .rev()
                .take_while(|m| m["role"] != "user")
                .find(|m| m["role"] == "tool")
                .map(|m| m["content"].to_string());
            match latest {
                None => call("read", "work_status", json!({})),
                Some(text) if text.contains(DISPATCH_ID) && text.contains("reported") => call(
                    "continue",
                    "continue_work",
                    json!({"requestId": DISPATCH_ID, "prompt": CHECK_AGAIN}),
                ),
                Some(text)
                    if text.contains(RECHECK_INPUT)
                        && text.contains("submitted")
                        && text.contains("accepted-fixture-session") =>
                {
                    (json!({"content": RECHECKED}), "stop")
                }
                _ => (
                    json!({"content": "Unexpected task control result."}),
                    "stop",
                ),
            }
        }
        _ if user.contains(WORKER_FINDING) => {
            let context = body["messages"].to_string();
            let content = if context.contains("Conversation work at the start of this turn")
                && user.contains("worker_result")
                && user.contains(DISPATCH_ID)
            {
                WORKER_DELIVERED
            } else {
                "Missing worker delivery or task context."
            };
            (json!({"content":content}), "stop")
        }
        None if !body["messages"].to_string().contains(NOTE) => (
            json!({"content": "No memory in the new conversation."}),
            "stop",
        ),
        None => call(
            "search",
            "eve__search",
            json!({"query": "deskfleet__", "limit": 50}),
        ),
        Some(result) if result.contains(DISCOVER) && result.contains(DISPATCH) => {
            call("discover", "eve__tool", json!({"name": DISCOVER}))
        }
        Some(result) if result.contains("image-smoke-worker") => call(
            "dispatch",
            "eve__tool",
            json!({"name": DISPATCH, "input": {
                "requestId": DISPATCH_ID,
                "machineId": machine_id.get_ref(), "provider": "codex", "prompt": "Run the fixture task"
            }}),
        ),
        Some(result) if result.contains("submitted") && follow_up => {
            (json!({"content": CONTINUED}), "stop")
        }
        Some(result) if result.contains("accepted-fixture-session") && follow_up => call(
            "send",
            "delegate",
            json!({
                "machineId":machine_id.get_ref(),"sessionId":"accepted-fixture-session","prompt":"Continue the fixture task"
            }),
        ),
        Some(result) if result.contains("accepted-fixture-session") => {
            (json!({"content": COMPLETED}), "stop")
        }
        Some(result) => (
            json!({"content": format!("Unexpected tool result: {result}")}),
            "stop",
        ),
    };
    let chunk = |delta: Value, reason: Option<&str>| {
        json!({
            "id": "chatcmpl-smoke", "model": "smoke-model", "object": "chat.completion.chunk", "created": 1,
            "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]
        })
    };
    HttpResponse::Ok()
        .content_type("text/event-stream")
        .body(format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            chunk(delta, None),
            chunk(json!({}), Some(reason))
        ))
}

// Exercise the compiled skill, authorized source-text lookup, and memory
// provider without letting the model set the original message or sender scope.
fn plan(result: Option<String>, machine: &str) -> (Value, &'static str) {
    match result {
        None => call("load", "eve__skill", json!({"name":"objectives"})),
        Some(text) if text.contains("advance_objective") => call(
            "create",
            "eve__tool",
            json!({"name":"deskfleet__deskfleet_team_objective","input":{
                "action":"create","objectiveId":OBJECTIVE,"criteria":"Review the fixture",
                "sharedConstraints":["Keep it read-only."],
                "assignments":[{"key":"review","role":"work","scope":"Read the fixture",
                    "machineId":machine,"workspaceId":"fixture","provider":"codex",
                    "dependsOn":[],"required":true,"context":"worktree"}]
            }}),
        ),
        Some(text) if text.contains(OBJECTIVE) && text.contains("commands") => call(
            "remember",
            "notes__remember",
            json!({"key":"summary","fact":NOTE}),
        ),
        Some(text) if text.contains("ok") => (json!({"content":PLANNED}), "stop"),
        Some(text) => (
            json!({"content":format!("Unexpected planning result: {text}")}),
            "stop",
        ),
    }
}

fn call(id: &str, name: &str, input: Value) -> (Value, &'static str) {
    (
        json!({"role":"assistant", "tool_calls":[{
            "index": 0, "id": id, "type": "function",
            "function":{"name": name, "arguments": input.to_string()}
        }]}),
        "tool_calls",
    )
}
