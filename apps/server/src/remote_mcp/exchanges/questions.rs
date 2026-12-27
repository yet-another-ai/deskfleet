//! Bind factual peer questions to a recipient and resume the exact waiting input.
use super::{
    Address, ApiError, AppState, Binding, Delivery, MachineAction, PeerActor, Result, Source,
    Value, bind, exchange_id, field, json, request_id, send, source_address, text_field,
};

pub(super) async fn ask(
    state: &AppState,
    source: &Source<'_>,
    actor: &PeerActor,
    addr: Address,
    machine_id: Option<&str>,
    args: &Value,
) -> Result<Value> {
    let team = source.team_id;

    let question = text_field(args, "question")?;
    let to_owner = args.get("sessionId").is_none();
    let (recipient, login_id) = if to_owner {
        if machine_id.is_some() || addr.machine_id.is_none() {
            return Err(ApiError::bad(
                "a hosted caller or explicit machine requires a target Session",
            ));
        }
        let context = &args["waitContext"];
        let origin = &context["origin"];
        let local = origin.get("teamId").is_none();
        if !local && origin["teamId"] != team {
            return Err(ApiError::forbidden());
        }
        let owner_source = Source {
            team_id: team,
            session_id: field(origin, "sessionId")?,
            machine_id: if local {
                source.machine_id
            } else {
                origin["machineId"].as_str()
            },
            super_agent: origin["kind"] == "superAgent",
            login_id: None,
        };
        let owner = source_address(state, &owner_source, actor).await?;
        let id = field(context, "assignmentId")?;
        let b = if local {
            Binding {
                owner,
                recipient: addr.clone(),
                login_id: None,
                device_id: actor.device_id.clone(),
                kind: "assignment".into(),
                operation: "local".into(),
                request_id: id.into(),
                review_objective: None,
                continued_from: None,
                input: json!({}),
            }
        } else {
            let prior = state
                .store
                .session_exchange(
                    team,
                    &actor.user_id,
                    &exchange_id(team, &actor.user_id, &owner, id),
                )
                .await?;
            let b: Binding =
                serde_json::from_value(prior.binding).map_err(|_| ApiError::internal())?;
            if prior.superseded_by.is_some()
                || b.kind != "assignment"
                || b.recipient.registration_id != addr.registration_id
                || (!b.recipient.session_id.is_empty() && b.recipient.session_id != addr.session_id)
            {
                return Err(ApiError::forbidden());
            }
            b
        };
        let proof = json!({
            "question": true,
            "requestId": id,
            "inputId": field(context, "inputId")?,
            "turnId": field(context, "turnId")?,
        });
        Delivery {
            team,
            user: &actor.user_id,
            binding: &b,
            from: &b.owner,
            to: &addr,
            proof: Some(proof),
        }
        .machine(state, id, None)
        .await?;
        (b.owner, b.login_id)
    } else {
        let target = machine_id
            .or(source.machine_id)
            .ok_or_else(|| ApiError::bad("target machineId is required"))?;
        let reg = state
            .store
            .authorize_registration(&actor.user_id, team, target, MachineAction::Manage)
            .await?;
        (
            Address::machine(&reg, field(args, "sessionId")?, false),
            source.login_id.map(String::from),
        )
    };
    let id = request_id(args)?;
    let mut input = args.clone();
    input["requestId"] = json!(id);
    let binding = Binding {
        owner: addr,
        recipient,
        login_id,
        device_id: actor.device_id.clone(),
        kind: "question".into(),
        operation: if to_owner { "askOwner" } else { "ask" }.into(),
        request_id: id,
        review_objective: None,
        continued_from: None,
        input,
    };
    let row = bind(state, team, actor, &binding).await?;
    let binding: Binding =
        serde_json::from_value(row.binding.clone()).map_err(|_| ApiError::internal())?;
    let text = format!(
        "DeskFleet peer question {} from Session {}. Reply using deskfleet_session_reply with this question ID.\n\n{}",
        row.id, binding.owner.session_id, question
    );
    send(
        state,
        team,
        &row,
        &binding,
        &binding.recipient,
        false,
        &text,
    )
    .await
}

pub(super) async fn reply(
    state: &AppState,
    team: &str,
    actor: &PeerActor,
    addr: &Address,
    args: &Value,
) -> Result<Value> {
    let row = state
        .store
        .session_exchange(team, &actor.user_id, field(args, "questionId")?)
        .await?;
    if row.recipient_key != addr.key() || row.binding["kind"] != "question" {
        return Err(ApiError::forbidden());
    }
    let b: Binding =
        serde_json::from_value(row.binding.clone()).map_err(|_| ApiError::internal())?;
    let answer = text_field(args, "answer")?;
    let row = state.store.answer_session_exchange(&row, answer).await?;
    let text = format!(
        "DeskFleet answer to question {} from Session {}.\nQuestion: {}\nAnswer: {}",
        row.id,
        addr.session_id,
        b.input["question"].as_str().unwrap_or_default(),
        answer
    );
    send(state, team, &row, &b, addr, true, &text).await
}
