//! Private Eve memory endpoint. The model supplies neither a scope nor a sender.
use super::{ApiError, AppState, HttpRequest, HttpResponse, Result, hash, mcp, web};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Request {
    List,
    Remember {
        operation_id: String,
        key: String,
        fact: String,
    },
    Forget {
        operation_id: String,
        key: String,
    },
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
    let mut response = HttpResponse::Ok();
    response.insert_header(("Cache-Control", "no-store"));
    let (operation, key, fact) = match body.into_inner() {
        Request::List => {
            let notes = state.store.cloud_agent_notes(team, user).await?;
            return Ok(response.json(json!({"notes":notes})));
        }
        Request::Remember {
            operation_id,
            key,
            fact,
        } => (operation_id, key, Some(fact)),
        Request::Forget { operation_id, key } => (operation_id, key, None),
    };
    if operation.trim().is_empty() || operation.len() > 1024 {
        return Err(ApiError::bad("invalid memory operation ID"));
    }
    let id = hash(&["note", &scope.session_id, &operation]);
    state
        .store
        .edit_cloud_agent_note(team, user, &id, &key, fact.as_deref())
        .await?;
    Ok(response.json(json!({"ok":true})))
}
