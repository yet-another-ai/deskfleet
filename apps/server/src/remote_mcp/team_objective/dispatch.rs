//! Dispatch a stored hosted assignment with the same consent, ownership and
//! idempotency checks as a direct remote Session tool call.
use super::super::DispatchBinding;
use super::{ApiError, AppState, Objective, PeerActor, Result, Source, string};
use actix_web::web;
use deskfleet_protocol::control::RemoteMcpOperation;
use serde_json::{Value, json};

pub(super) async fn stored_command(
    state: &web::Data<AppState>,
    src: &Source<'_>,
    actor: &PeerActor,
    owner: &str,
    obj: &Objective,
    args: &Value,
    objective_key: &str,
) -> Result<Value> {
    if src.machine_id.is_some() || src.login_id.is_none() {
        return Err(ApiError::forbidden());
    }
    let request = string(args, "requestId")?;
    if args.as_object().is_none_or(|fields| fields.len() != 3) {
        return Err(ApiError::bad(
            "Dispatch accepts only action, objectiveId and requestId",
        ));
    }

    let stale =
        || ApiError::bad("Assignment is no longer ready. Advance to inspect current commands");
    let (plan, attempt) = obj
        .branches
        .iter()
        .filter(|b| !b.stopped)
        .filter_map(|b| Some((&b.plan, b.current()?)))
        .find(|(_, a)| a.request_id == request)
        .ok_or_else(stale)?;
    let machine = &attempt.session_spec.machine_id;
    let mut receipt = json!({
        "objectiveId":args["objectiveId"], "requestId":request, "machineId":machine,
    });
    if let Some(evidence) = &attempt.evidence {
        receipt["status"] = json!("reported");
        receipt["sessionId"] = evidence.worker["sessionId"].clone();
        receipt["inputId"] = evidence.worker["inputId"].clone();
        return Ok(receipt);
    }
    if obj.status() != "working" || attempt.outcome.is_some() {
        return Err(stale());
    }
    // Cited reports may have lost access since the command was frozen. Check
    // current consent again without rewriting the original prompt on a replay.
    for report in &plan.source_reports {
        super::sources::excerpt(state, src, actor, owner, report).await?;
    }
    let command = attempt.command.as_ref().ok_or_else(stale)?;
    let op = match command["tool"].as_str() {
        Some("deskfleet_remote_session_create") => RemoteMcpOperation::SessionCreate,
        Some("deskfleet_remote_session_send") => RemoteMcpOperation::SessionSend,
        _ => return Err(ApiError::internal()),
    };
    let mut input = command["arguments"].clone();
    if input["requestId"] != request || input["machineId"] != *machine {
        return Err(ApiError::internal());
    }
    input
        .as_object_mut()
        .ok_or_else(ApiError::internal)?
        .remove("machineId");
    // Only trusted stored implementation commands can release a reviewer.
    // The lookup key stays in the server's exchange binding.
    let binding = if plan.role == super::model::Role::Implement {
        DispatchBinding::ReviewSource(objective_key)
    } else {
        DispatchBinding::Direct
    };
    let result = super::super::dispatch_machine(
        state,
        *src,
        actor.clone(),
        op,
        Some(machine),
        &input,
        binding,
    )
    .await?
    .into_inner();

    // Create returns a snapshot with an embedded receipt. Send returns the
    // receipt directly. Keep worker conversation content out of both responses.
    let submitted = result.get("delegationReceipt").unwrap_or(&result);
    let session = submitted["sessionId"]
        .as_str()
        .or_else(|| result["session"]["id"].as_str())
        .or_else(|| input["sessionId"].as_str())
        .filter(|session| !session.is_empty())
        .ok_or_else(ApiError::internal)?;
    if input["sessionId"]
        .as_str()
        .is_some_and(|expected| expected != session)
    {
        return Err(ApiError::internal());
    }
    receipt["status"] = json!("dispatched");
    receipt["sessionId"] = json!(session);
    receipt["inputId"] = submitted["inputId"].clone();
    Ok(receipt)
}
