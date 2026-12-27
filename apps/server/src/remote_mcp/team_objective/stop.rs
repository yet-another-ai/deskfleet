//! Stop from the conversation panel or hosted coordinator using only a durable assignment or goal ID.
//! A reconnect may retry an existing stop, never initiate one on a new revision.
use super::{
    ApiError, AppState, Objective, PeerActor, Result, Source, changed, cloud_agent, exchanges,
};
use actix_web::web;
use deskfleet_control_store::session_exchanges::{ExchangeAddresses, SessionExchange};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum StopWork {
    Objective {
        objective_id: Uuid,
        revision: u32,
        #[serde(default)]
        resume_only: bool,
    },
    Assignment {
        request_id: Uuid,
        #[serde(default)]
        resume_only: bool,
    },
}

pub(crate) async fn stop_work(
    state: &web::Data<AppState>,
    source: &Source<'_>,
    actor: &PeerActor,
    target: StopWork,
) -> Result<bool> {
    let (request, resume) = match target {
        StopWork::Objective {
            objective_id,
            revision,
            resume_only,
        } => {
            let result = super::handle(
                state,
                source,
                actor,
                &json!({
                    "action": "stop", "objectiveId": objective_id,
                    "expectedRevision": revision, "resumeOnly": resume_only
                }),
            )
            .await?;
            return Ok(result["stopPending"] == false);
        }
        StopWork::Assignment {
            request_id,
            resume_only,
        } => (request_id.to_string(), resume_only),
    };
    let team = source.team_id;
    let user = &actor.user_id;
    let owner = exchanges::objective_owner(state, source, actor).await?;
    let row = standalone(state, team, user, &owner, &request).await?;
    let fenced = row.superseded_by.as_deref() == Some(row.id.as_str());
    if !fenced && (resume || row.superseded_by.is_some() || row.returned) {
        return Err(changed());
    }
    let marker = cloud_agent::hash(&["assignment-stop", team, user, &owner, &request]);
    if fenced {
        // A lost reply after confirmation must remain confirmed even offline.
        match state.store.session_exchange(team, user, &marker).await {
            Ok(ack)
                if ack.owner_key == owner
                    && ack.binding["kind"] == "assignmentStop"
                    && ack.binding["requestId"] == request =>
            {
                return Ok(true);
            }
            Ok(_) => return Err(changed()),
            Err(super::StoreError::NotFound) => {}
            Err(error) => return Err(error.into()),
        }
    }
    let machine = row.binding["recipient"]["machineId"]
        .as_str()
        .ok_or_else(changed)?;
    let result =
        exchanges::stop_objective_assignment(state, source, actor, machine, &request).await?;
    if matches!(
        result["status"].as_str(),
        Some("stopped" | "finished" | "not_dispatched")
    ) {
        // Keep the original answer intact. The assignment fence alone does
        // not prove remote cancellation, including across server restarts.
        state
            .store
            .bind_session_exchange(
                team,
                user,
                &marker,
                ExchangeAddresses {
                    owner: &owner,
                    recipient: &row.recipient_key,
                },
                &json!({"kind":"assignmentStop","requestId":request}),
                None,
            )
            .await?;
        return Ok(true);
    }
    Ok(false)
}

/// A branch must stay under the control of its owning objective, even if
/// someone supplies an earlier attempt ID directly from the worker journal.
pub(super) async fn standalone(
    state: &AppState,
    team: &str,
    user: &str,
    owner: &str,
    request: &str,
) -> Result<SessionExchange> {
    let key = exchanges::assignment_id(team, user, owner, request);
    let row = state.store.session_exchange(team, user, &key).await?;
    if row.owner_key != owner
        || row.binding["kind"] != "assignment"
        || row.binding["requestId"] != request
    {
        return Err(ApiError::forbidden());
    }
    // A branch must be stopped through its owning objective to invalidate
    // dependants and keep retries attached to the correct revision.
    let mut cursor = None;
    loop {
        let page = state
            .store
            .team_objectives(team, user, owner, cursor.as_deref())
            .await?;
        let Some(last) = page.last() else { break };
        cursor = Some(last.id.clone());
        for goal in page {
            if let Some(text) = goal.answer {
                let objective: Objective =
                    serde_json::from_str(&text).map_err(|_| ApiError::internal())?;
                if objective
                    .branches
                    .iter()
                    .flat_map(|b| &b.attempts)
                    .any(|a| a.request_id == request)
                {
                    return Err(changed());
                }
            }
        }
    }
    Ok(row)
}
