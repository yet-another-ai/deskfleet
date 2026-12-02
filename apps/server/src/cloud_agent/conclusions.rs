//! The conversation history includes accepted objectives even if the provider
//! lost its original acceptance acknowledgement.
use super::{AppState, Result, TeamAction, authorize, require_session};
use actix_web::{HttpRequest, HttpResponse, web};
use deskfleet_control_store::{Error as StoreError, policies::MachineAction};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Query {
    machine_id: Option<String>,
}

pub(super) async fn list(
    request: HttpRequest,
    state: web::Data<AppState>,
    path: web::Path<(String, String)>,
    query: web::Query<Query>,
) -> Result<HttpResponse> {
    let (team, session) = path.into_inner();
    let login = authorize(&request, &state, &team, TeamAction::Read).await?;
    let registration = match &query.machine_id {
        Some(machine) => {
            let registration = state
                .store
                .authorize_registration(&login.user.id, &team, machine, MachineAction::Read)
                .await?;
            // Match the history picker: include archived machine Sessions and
            // exclude revoked registrations, deleted Sessions and stale inventory.
            let visible = state
                .store
                .super_agent_sessions(&team)
                .await?
                .iter()
                .any(|entry| {
                    entry.session_id == session && entry.machine_id.as_ref() == Some(machine)
                });
            if !visible {
                return Err(StoreError::NotFound.into());
            }
            Some(registration.id)
        }
        None => {
            require_session(&state, &team, &session).await?;
            None
        }
    };
    let rows = crate::remote_mcp::published_conclusions(
        &state,
        &team,
        &crate::api::actor(&login),
        registration.as_deref(),
        &session,
    )
    .await?;
    Ok(HttpResponse::Ok().json(rows))
}
