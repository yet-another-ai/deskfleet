use crate::{AppState, auth, error::Result};
use actix_web::{HttpRequest, HttpResponse, http::header::CACHE_CONTROL, web};
use serde::Deserialize;

pub(crate) async fn watermarks(
    req: HttpRequest,
    state: web::Data<AppState>,
    team: web::Path<String>,
) -> Result<HttpResponse> {
    let user = auth::user(&req, &state).await?;
    let page = state.store.sync_watermarks(&user.user.id, &team).await?;
    Ok(HttpResponse::Ok()
        .insert_header((CACHE_CONTROL, "private, no-store"))
        .json(page))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Options {
    after: Option<String>,
    epoch: Option<String>,
    limit: Option<u32>,
}

pub(crate) async fn changes(
    req: HttpRequest,
    state: web::Data<AppState>,
    path: web::Path<(String, String)>,
    query: web::Query<Options>,
) -> Result<HttpResponse> {
    let user = auth::user(&req, &state).await?;
    let page = state
        .store
        .sync_changes(
            &user.user.id,
            &path.0,
            &path.1,
            query.after.as_deref(),
            query.epoch.as_deref(),
            query.limit.unwrap_or(128),
        )
        .await?;
    Ok(HttpResponse::Ok()
        .insert_header((CACHE_CONTROL, "private, no-store"))
        .json(page))
}
