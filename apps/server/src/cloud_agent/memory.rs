//! Settings and Eve both use the current authenticated member. Only Eve can
//! propose a change. Only a person in settings can promote a proposal.
use super::{
    ApiError, AppState, HttpRequest, HttpResponse, Result, TeamAction, authorize, hash, mcp,
    request_key, web,
};
use deskfleet_control_store::{CloudAgentMemoryEdit, MemoryAction, MemoryStatus};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Read {
    List,
    History { key: String },
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Request {
    Read(Read),
    Edit(CloudAgentMemoryEdit),
}

fn result(status: MemoryStatus) -> HttpResponse {
    let ok = !matches!(status, MemoryStatus::NotFound | MemoryStatus::Replayed);
    HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(json!({"ok":ok, "status":status}))
}

pub(super) async fn get(
    req: HttpRequest,
    state: web::Data<AppState>,
    team: web::Path<String>,
) -> Result<HttpResponse> {
    let login = authorize(&req, &state, &team, TeamAction::UseSuperAgent).await?;
    Ok(HttpResponse::Ok().json(
        state
            .store
            .cloud_agent_memory(&team, &login.user.id)
            .await?,
    ))
}

pub(super) async fn edit(
    req: HttpRequest,
    state: web::Data<AppState>,
    team: web::Path<String>,
    edit: web::Json<CloudAgentMemoryEdit>,
) -> Result<HttpResponse> {
    let login = authorize(&req, &state, &team, TeamAction::UseSuperAgent).await?;
    if edit.action == MemoryAction::Suggest {
        return Err(ApiError::bad("suggestions require a source conversation"));
    }
    let user = &login.user.id;
    let id = hash(&[
        "note-settings",
        &request_key(user, &team, &edit.operation_id)?,
    ]);
    Ok(result(
        state
            .store
            .edit_cloud_agent_note(&team, user, &id, None, &edit)
            .await?,
    ))
}

pub(super) async fn handle(
    req: HttpRequest,
    state: web::Data<AppState>,
    body: web::Json<Request>,
) -> Result<HttpResponse> {
    let (login, scope) = mcp::authorize_caller(&req, &state).await?;
    // Worker wake-ups can carry the delegating user's login but never a human
    // delivery proof. They must not read, create or alter that person's notes.
    if scope.user_request_hash.as_deref().is_none_or(str::is_empty) {
        return Err(ApiError::forbidden());
    }
    let team = &scope.team_id;
    let user = &login.user.id;
    match body.into_inner() {
        Request::Read(read) => {
            let memory = state.store.cloud_agent_memory(team, user).await?;
            let data = match read {
                Read::List => json!({"notes":memory.notes}),
                Read::History { key } => json!({"history":memory.previous(&key)?}),
            };
            Ok(HttpResponse::Ok()
                .insert_header(("Cache-Control", "no-store"))
                .json(data))
        }
        Request::Edit(edit) => {
            if matches!(edit.action, MemoryAction::Confirm | MemoryAction::Dismiss) {
                return Err(ApiError::forbidden());
            }
            if edit.operation_id.trim().is_empty() || edit.operation_id.len() > 1024 {
                return Err(ApiError::bad("invalid memory operation ID"));
            }
            let id = match scope.user_request_key.as_deref().filter(|s| !s.is_empty()) {
                Some(key) => hash(&[
                    "note-delivery",
                    &scope.session_id,
                    key,
                    &edit.operation_topic()?,
                ]),
                None => hash(&["note", &scope.session_id, &edit.operation_id]),
            };
            Ok(result(
                state
                    .store
                    .edit_cloud_agent_note(team, user, &id, Some(&scope.session_id), &edit)
                    .await?,
            ))
        }
    }
}
