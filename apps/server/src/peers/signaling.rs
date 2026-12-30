//! Shared SDP exchanges without retaining SQL locks while awaiting a daemon.

use super::{
    Caller, authorize_webrtc, binding, issued_ice_servers, normalize_candidate, revoke_failed_setup,
};
use crate::{
    AppState,
    error::{ApiError, Result},
};
use actix_web::{HttpRequest, http::StatusCode, web};
use deskfleet_control_store::{PeerCandidateState, PeerOfferState};
use deskfleet_protocol::control::{ControlMessage, PeerAuthorization};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::Semaphore;

const NEGOTIATION_TIMEOUT: Duration = Duration::from_secs(60);
const EVENT_WINDOW_MS: i64 = 1_000;
static EVENT_WORK: Semaphore = Semaphore::const_new(256);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Offer {
    pub(super) sdp: String,
    #[serde(default)]
    pub(super) options: Value,
}

pub async fn offer(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
    b: web::Json<Offer>,
) -> Result<web::Json<Value>> {
    offer_peer(&Caller::User(&req), &s, &p, &b).await
}

pub(super) async fn offer_peer(
    caller: &Caller<'_>,
    s: &AppState,
    id: &str,
    b: &Offer,
) -> Result<web::Json<Value>> {
    let (authorization, registration_id) = authorize_webrtc(caller, s, id).await?;
    binding(&b.sdp)?;
    let state = s.store.prepare_peer_offer(id, &b.sdp, &b.options).await?;
    let answer = match state {
        PeerOfferState::Answered(answer) => Ok(answer),
        PeerOfferState::Start | PeerOfferState::Waiting => {
            negotiate(s, id, b, &authorization, &registration_id, state).await
        }
    };
    // The grant can be revoked while the first request waits on another host.
    let answer = match answer {
        Ok(answer) => authorize_webrtc(caller, s, id).await.map(|_| answer),
        failed => failed,
    };
    if let Err(error) = &answer
        && withdrawn(error)
    {
        // That revocation's notice can reach the daemon before this offer creates
        // its peer and close nothing. Notify again now that the offer was answered
        // or abandoned.
        revoke_failed_setup(s, &authorization, "negotiation_failed", error).await;
    }
    Ok(web::Json(json!({"sdp":answer?})))
}

/// Login, access, and grant checks that fail once the grant has been withdrawn.
fn withdrawn(error: &ApiError) -> bool {
    matches!(
        error.status,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
    )
}

/// Exchange or await the daemon's answer, including one another instance committed.
async fn negotiate(
    s: &AppState,
    peer_id: &str,
    offer: &Offer,
    authorization: &PeerAuthorization,
    registration_id: &str,
    state: PeerOfferState,
) -> Result<String> {
    let result = tokio::time::timeout(NEGOTIATION_TIMEOUT, async {
        if state == PeerOfferState::Start {
            exchange_offer(s, peer_id, offer, authorization, registration_id).await
        } else {
            wait_answer(s, peer_id).await
        }
    })
    .await
    .unwrap_or_else(|_| Err(ApiError::bad("negotiation timed out; create a new peer")));
    let error = match result {
        Ok(answer) => return Ok(answer),
        Err(error) => error,
    };
    if let Some(answer) = recover_committed_answer(s, peer_id).await? {
        return Ok(answer);
    }
    if s.store.fail_peer_offer(peer_id).await? {
        // The caller notifies a withdrawn grant once.
        if !withdrawn(&error) {
            revoke_failed_setup(s, authorization, "negotiation_failed", &error).await;
        }
        return Err(error);
    }
    // Answer committed between the first check and fail.
    recover_committed_answer(s, peer_id).await?.ok_or(error)
}

/// Shared negotiations may finish on another instance while this request fails.
async fn recover_committed_answer(s: &AppState, peer_id: &str) -> Result<Option<String>> {
    match s.store.peer_answer(peer_id).await {
        Ok(answer) => Ok(answer),
        Err(deskfleet_control_store::Error::Invalid(_)) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

async fn exchange_offer(
    s: &AppState,
    peer_id: &str,
    offer: &Offer,
    authorization: &PeerAuthorization,
    registration_id: &str,
) -> Result<String> {
    let ice_servers = issued_ice_servers(s, authorization).await?;
    let result = s
        .hub
        .request(
            registration_id,
            "peer.offer",
            json!({
                "peerId": peer_id, "sdp": offer.sdp, "authorization": authorization,
                "iceServers": ice_servers,
                "options": offer.options,
            }),
            Some(authorization.actor.clone()),
        )
        .await?;
    let answer = result["sdp"]
        .as_str()
        .ok_or_else(|| ApiError::bad("daemon returned no SDP answer"))?;
    binding(answer)?;
    let pending = s.store.finish_peer_offer(peer_id, answer).await?;
    for candidate in pending {
        let candidate = normalize_candidate(&offer.sdp, candidate)?;
        s.store.peer_owner(peer_id, registration_id).await?;
        send_candidate(s, peer_id, registration_id, candidate).await?;
    }
    Ok(answer.into())
}

async fn wait_answer(s: &AppState, peer_id: &str) -> Result<String> {
    let mut delay = Duration::from_millis(10);
    let max_delay = Duration::from_millis(100);
    loop {
        if let Some(answer) = s.store.peer_answer(peer_id).await? {
            return Ok(answer);
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(max_delay);
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Candidate {
    candidate: Value,
}

pub async fn candidate(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
    b: web::Json<Candidate>,
) -> Result<web::Json<Value>> {
    candidate_peer(&Caller::User(&req), &s, &p, b.into_inner().candidate).await
}

pub(super) async fn candidate_peer(
    caller: &Caller<'_>,
    s: &AppState,
    id: &str,
    candidate: Value,
) -> Result<web::Json<Value>> {
    let (_authorization, registration_id) = authorize_webrtc(caller, s, id).await?;
    if let PeerCandidateState::Ready { offer } =
        s.store.queue_peer_candidate(id, &candidate).await?
    {
        let candidate = normalize_candidate(&offer, candidate)?;
        send_candidate(s, id, &registration_id, candidate).await?;
    }
    Ok(web::Json(json!({})))
}

async fn send_candidate(
    s: &AppState,
    peer_id: &str,
    machine: &str,
    candidate: Value,
) -> Result<()> {
    s.hub
        .request(
            machine,
            "peer.candidate",
            json!({"peerId":peer_id,"candidate":candidate}),
            None,
        )
        .await?;
    Ok(())
}

/// Run away from the socket reader: an ICE event can precede the offer response
/// that the same reader must deliver. Other instances observe the shared answer.
pub(crate) async fn daemon_event(
    s: &AppState,
    machine: &str,
    connection: &str,
    peer_id: String,
    mut event: Value,
) -> Result<()> {
    super::events::validate(&event)?;
    let budget = format!("peer-events:{machine}");
    let _permit = loop {
        let permit = EVENT_WORK
            .acquire()
            .await
            .expect("static semaphore stays open");
        if s.store
            .auth_rate_limit(&budget, 128, EVENT_WINDOW_MS)
            .await?
        {
            break permit;
        }
        if !s.hub.is_current(machine, connection).await {
            return Err(ApiError::unavailable());
        }
        // Waiting consumes one of this socket's bounded slots. Other
        // registrations can use the process-wide permit immediately.
        drop(permit);
        let remaining_ms =
            EVENT_WINDOW_MS - deskfleet_control_store::now_ms().rem_euclid(EVENT_WINDOW_MS);
        tokio::time::sleep(Duration::from_millis(remaining_ms as u64)).await;
    };
    let mut owner = s.store.peer_owner(&peer_id, machine).await?;
    if !s.hub.is_current(machine, connection).await {
        return Err(ApiError::unavailable());
    }
    if event["kind"] == "iceCandidate" {
        let answer = tokio::time::timeout(NEGOTIATION_TIMEOUT, wait_answer(s, &peer_id))
            .await
            .map_err(|_| ApiError::bad("peer answer unavailable; create a new peer"))??;
        event["candidate"] = normalize_candidate(&answer, event["candidate"].take())?;
        if !s.hub.is_current(machine, connection).await {
            return Err(ApiError::unavailable());
        }
        owner = s.store.peer_owner(&peer_id, machine).await?;
    }
    let closed = event["kind"] == "stateChanged"
        && matches!(event["state"].as_str(), Some("closed" | "failed"));
    let (login, grant) = owner;
    let delivered = if super::mcp_delegated_source(&grant).is_some() {
        super::mcp::signal(s, &grant, event).await
    } else {
        s.hub
            .send_client(
                &login,
                ControlMessage::PeerEvent {
                    peer_id: peer_id.clone(),
                    event,
                },
            )
            .await
    };
    // Revoke even when the client notify fails so heartbeat reconcile cannot
    // keep advertising a peer the daemon already shut down.
    if closed {
        let peers = s.store.revoke_peer(&peer_id).await?;
        s.hub.revoke(peers, "peer_closed").await?;
    }
    delivered
}

#[cfg(test)]
#[path = "shared_tests.rs"]
mod tests;
