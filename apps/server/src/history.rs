use actix_web::{HttpRequest, web};
use deskfleet_control_store::{HistoryUpload, MachineAuth};
use deskfleet_protocol::control::ControlMessage;
use serde_json::{Value, json};

use crate::{
    AppState, auth,
    error::{ApiError, Result},
};

pub async fn sync_heads(
    req: HttpRequest,
    s: web::Data<AppState>,
    rows: web::Json<Vec<Value>>,
) -> Result<web::Json<Value>> {
    let m = auth::machine(&req, &s).await?;
    let ids = s
        .store
        .publish_session_heads(&m, rows.into_inner())
        .await
        .map_err(auth::machine_auth_error)?;
    if !ids.is_empty() {
        // All accepted heads share one authenticated registration. Retries
        // must reissue the hints even if the rows already committed.
        let users = s.store.team_user_ids(&m.machine.team_id).await?;
        s.hub
            .notify_session_heads(&users, &m.machine.team_id, &m.machine.machine_id, &ids)
            .await?;
    }
    // A catalog replacement can remove one Session from a mixed batch.
    // Only clear the daemon's pending records for accepted membership keys.
    Ok(web::Json(json!({"accepted": ids})))
}

pub async fn sync_history(
    req: HttpRequest,
    s: web::Data<AppState>,
    b: web::Json<HistoryUpload>,
) -> Result<web::Json<Value>> {
    let m = auth::machine(&req, &s).await?;
    let seq = ingest(&s, &m, b.into_inner()).await?;
    Ok(web::Json(json!({"lastEventSeq": seq})))
}

/// Individual commits and acknowledgements let a failed Session retry independently.
pub async fn sync_histories(
    req: HttpRequest,
    s: web::Data<AppState>,
    batch: web::Json<Vec<HistoryUpload>>,
) -> Result<web::Json<Value>> {
    let m = auth::machine(&req, &s).await?;
    if batch.is_empty() || batch.len() > 16 {
        return Err(ApiError::bad(
            "history upload must contain 1 to 16 Sessions",
        ));
    }
    let mut results = Vec::with_capacity(batch.len());
    for history in batch.into_inner() {
        let id = history.session_id.clone();
        results.push(match ingest(&s, &m, history).await {
            Ok(seq) => json!({"sessionId": id, "lastEventSeq": seq}),
            Err(error) if error.code == "machine_credential_rejected" => return Err(error),
            Err(error) if error.code == "history_base_missing" => {
                json!({"sessionId": id, "error": error.message, "code": error.code})
            }
            Err(error) => json!({"sessionId": id, "error": error.message}),
        });
    }
    Ok(web::Json(json!(results)))
}

async fn ingest(s: &AppState, m: &MachineAuth, b: HistoryUpload) -> Result<String> {
    let session_id = b.session_id.clone();
    let (seq, notifications, invalidate) = s
        .store
        .sync_machine_history(m, b)
        .await
        .map_err(auth::machine_auth_error)?;
    let team_id = m.machine.team_id.clone();
    let machine_id = m.machine.machine_id.clone();
    // Mid-backfill event pages stay quiet. Snapshot acceptance and closing a
    // contiguous event gap still notify so offline open readers can catch up
    // without occupying every RegistrationSync turn during the flood.
    if invalidate {
        s.notify_team(
            &team_id,
            ControlMessage::CatalogChanged {
                team_id: team_id.clone(),
                machine_id: machine_id.clone(),
                session_id: Some(session_id),
            },
        )
        .await?;
    }
    if !notifications.is_empty()
        && let Some(queue) = &s.push_queue
    {
        let store = s.store.clone();
        let push = s.push.clone();
        queue.submit(async move {
            push.notify_session_events(&store, &team_id, &machine_id, notifications)
                .await;
        });
    }
    Ok(seq)
}
