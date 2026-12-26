//! The conversation history includes accepted objectives even if the provider
//! lost its original acceptance acknowledgement.
use super::{AppState, Result, TeamAction, authorize, require_session};
use crate::remote_mcp::{self, StopWork};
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
    conversation(request, state, path, query, false).await
}

pub(super) async fn work(
    request: HttpRequest,
    state: web::Data<AppState>,
    path: web::Path<(String, String)>,
    query: web::Query<Query>,
) -> Result<HttpResponse> {
    conversation(request, state, path, query, true).await
}

async fn conversation(
    request: HttpRequest,
    state: web::Data<AppState>,
    path: web::Path<(String, String)>,
    query: web::Query<Query>,
    active_work: bool,
) -> Result<HttpResponse> {
    let (team, session) = path.into_inner();
    let login = authorize(&request, &state, &team, TeamAction::Read).await?;
    let registration =
        visible_registration(&state, &login.user.id, &team, &session, &query).await?;
    let actor = crate::api::actor(&login);
    let registration = registration.as_deref();
    let rows = if active_work {
        remote_mcp::published_work(&state, &team, &actor, registration, &session).await?
    } else {
        remote_mcp::published_conclusions(&state, &team, &actor, registration, &session).await?
    };
    Ok(HttpResponse::Ok().json(rows))
}

pub(super) async fn stop(
    request: HttpRequest,
    state: web::Data<AppState>,
    path: web::Path<(String, String)>,
    query: web::Query<Query>,
    body: web::Json<StopWork>,
) -> Result<HttpResponse> {
    let (team, session) = path.into_inner();
    let login = authorize(&request, &state, &team, TeamAction::UseSuperAgent).await?;
    visible_registration(&state, &login.user.id, &team, &session, &query).await?;
    if query.machine_id.is_none() {
        super::require_active_session(&state, &team, &session).await?;
    }
    let source = remote_mcp::Source {
        login_id: Some(&login.id),
        team_id: &team,
        session_id: &session,
        machine_id: query.machine_id.as_deref(),
        super_agent: true,
    };
    remote_mcp::stop_work(
        &state,
        &source,
        &crate::api::actor(&login),
        body.into_inner(),
    )
    .await?;
    Ok(HttpResponse::NoContent().finish())
}

async fn visible_registration(
    state: &AppState,
    user: &str,
    team: &str,
    session: &str,
    query: &Query,
) -> Result<Option<String>> {
    Ok(match &query.machine_id {
        Some(machine) => {
            let registration = state
                .store
                .authorize_registration(user, team, machine, MachineAction::Read)
                .await?;
            // Match the history picker: include archived machine Sessions and
            // exclude revoked registrations, deleted Sessions and stale inventory.
            let visible = state
                .store
                .super_agent_sessions(team)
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
            require_session(state, team, session).await?;
            None
        }
    })
}
