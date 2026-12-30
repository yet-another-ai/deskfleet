//! Central grants for an authenticated local IPC claim, without ICE or relay allocation.

use super::{Caller, Create, PeerTransport, authorize, create_grant, revoke_failed_setup};
use crate::{
    AppState,
    error::{ApiError, Result},
};
use actix_web::{HttpRequest, web};
use serde_json::{Value, json};

pub async fn create(
    req: HttpRequest,
    s: web::Data<AppState>,
    b: web::Json<Create>,
) -> Result<web::Json<Value>> {
    if !matches!(b.purpose.as_str(), "agent" | "terminal") {
        return Err(ApiError::bad("unsupported local peer purpose"));
    }
    let caller = Caller::User(&req);
    let (authorization, actor, expires, registration_id) =
        create_grant(&caller, &s, &b, PeerTransport::Local, None).await?;
    let id = &authorization.peer_id;
    s.store
        .reserve_peer(&authorization, &actor.id, expires)
        .await?;
    // The daemon receives this secret over its trusted control connection and
    // consumes it once when the local main process claims the IPC attachment.
    // It is deliberately absent from the grant, journals, and reconciliation.
    let payload = json!({
        "peerId": id,
        "authorization": authorization,
        "token": deskfleet_control_store::secret(),
    });
    let result = async {
        s.hub
            .request(
                &registration_id,
                "peer.local",
                payload.clone(),
                Some(authorization.actor.clone()),
            )
            .await?;
        // Logout, removal, and expiry can happen while another API instance
        // delivers the request to the daemon. Never return a newly revoked claim.
        authorize(&caller, &s, id).await?;
        s.store.activate_peer(id).await?;
        Ok(())
    }
    .await;
    if let Err(error) = result {
        revoke_failed_setup(&s, &authorization, "local_connection_failed", &error).await;
        return Err(error);
    }
    Ok(web::Json(payload))
}
