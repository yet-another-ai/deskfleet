//! Authenticated machine and viewer sockets, with bounded outbound queues.
use crate::hub::outbox::{self, Outbound};
use crate::{
    AppState,
    error::{ApiError, Result, is_desktop_error_reason},
};
use actix_web::{HttpRequest, HttpResponse, web};
use actix_ws::{CloseCode, CloseReason};
use deskfleet_protocol::control::{ControlMessage, RpcError};
use futures_util::StreamExt;
use serde_json::Value;
use std::time::Duration;

pub(crate) mod peer_events;

pub async fn daemon(
    req: HttpRequest,
    payload: web::Payload,
    state: web::Data<AppState>,
) -> Result<HttpResponse> {
    connect(req, payload, state, true).await
}
pub async fn client(
    req: HttpRequest,
    payload: web::Payload,
    state: web::Data<AppState>,
) -> Result<HttpResponse> {
    connect(req, payload, state, false).await
}
async fn connect(
    req: HttpRequest,
    payload: web::Payload,
    state: web::Data<AppState>,
    is_daemon: bool,
) -> Result<HttpResponse> {
    let browser_session = if !is_daemon {
        if let Some(token) = crate::auth::cookie_token(&req) {
            crate::auth::browser_origin(&req, &state)?;
            Some(state.store.authenticate(&token).await?)
        } else {
            None
        }
    } else {
        None
    };
    let (response, mut session, stream) =
        actix_ws::handle(&req, payload).map_err(|_| ApiError::bad("invalid WebSocket upgrade"))?;
    actix_web::rt::spawn(async move {
        let mut stream = stream
            .max_frame_size(64 * 1024 * 1024)
            .aggregate_continuations()
            .max_continuation_size(64 * 1024 * 1024);
        let identity = if let Some(s) = browser_session {
            Ok((s.id, None, Some(s.user.id), None))
        } else {
            let first = tokio::time::timeout(Duration::from_secs(30), stream.next()).await;
            let token = match first {
                Ok(Some(Ok(actix_ws::AggregatedMessage::Text(text)))) => {
                    match serde_json::from_str::<ControlMessage>(&text) {
                        Ok(ControlMessage::Authenticate { token }) if token.len() < 512 => token,
                        // Rejected shape: the peer must stop using this token.
                        _ => {
                            let _ = session
                                .close(Some(close_reason(pre_auth_close(PreAuthOutcome::Reject))))
                                .await;
                            return;
                        }
                    }
                }
                // Timeout, disconnect, or non-text first frame: retry without revoking.
                // Daemons persist 4401/4403 as a permanent local logout; a later re-enrollment
                // would mint a new machine while the old server row stays offline forever.
                _ => {
                    let _ = session
                        .close(Some(close_reason(pre_auth_close(PreAuthOutcome::Retry))))
                        .await;
                    return;
                }
            };
            if is_daemon {
                state.store.authenticate_machine(&token).await.map(|m| {
                    (
                        m.machine.id,
                        Some(m.machine.team_id),
                        None,
                        Some(m.machine.machine_id),
                    )
                })
            } else {
                state
                    .store
                    .authenticate(&token)
                    .await
                    .map(|s| (s.id, None, Some(s.user.id), None))
            }
        };
        let (id, team, user, machine_id) = match identity {
            Ok(identity) => identity,
            Err(error) => {
                let _ = session
                    .close(Some(close_reason(store_failure_close(&error, 4401))))
                    .await;
                return;
            }
        };
        let connection_id = uuid::Uuid::new_v4().to_string();
        let (send, mut receive) = outbox::channel(128);
        let (shutdown, mut shutdown_rx) = tokio::sync::watch::channel(None);
        if let Some(user) = &user {
            if state
                .hub
                .add_client(&id, user, &connection_id, send, shutdown)
                .await
                .is_err()
            {
                let _ = session.close(Some(close_reason(1012))).await;
                return;
            }
        } else {
            if state
                .hub
                .add_daemon(
                    &id,
                    team.as_deref().expect("daemon identity has a Team"),
                    machine_id
                        .as_deref()
                        .expect("daemon identity has a Machine"),
                    &connection_id,
                    send,
                    shutdown,
                )
                .await
                .is_err()
            {
                state.hub.remove_daemon(&id, &connection_id).await;
                let _ = session.close(Some(close_reason(1012))).await;
                return;
            }
            if let Err(error) = state.store.machine_seen(&id).await {
                tracing::warn!(
                    registration_id = %id,
                    %error,
                    "failed to record daemon connection heartbeat"
                );
            }
        }
        let ready = ControlMessage::Ready {
            server_id: state.config.public_url.clone(),
            machine_id: machine_id.clone(),
            team_id: team.clone(),
        };
        let setup = async {
            send_json(&mut session, &ready).await?;
            if is_daemon {
                state
                    .hub
                    .reconcile_daemon(&id, &connection_id)
                    .await
                    .map_err(|_| ())?;
                if let Some(team) = &team
                    && state
                        .notify_team(
                            team,
                            ControlMessage::Presence {
                                team_id: team.clone(),
                                machine_id: machine_id
                                    .clone()
                                    .expect("daemon identity has a Machine"),
                                online: true,
                            },
                        )
                        .await
                        .is_err()
                {
                    // Registration already committed; match enrollment's non-fatal roster notify.
                    tracing::warn!("daemon registered but presence notification failed");
                }
            }
            Ok::<_, ()>(())
        }
        .await;
        // A failed initial reconciliation is a service failure, not a normal close.
        let mut close_code = if setup.is_ok() { 1000 } else { 1012 };
        let mut close_cause = if setup.is_ok() {
            "transport_closed"
        } else {
            "setup_failed"
        };
        let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
        let mut last_pong = std::time::Instant::now();
        let peer_events = is_daemon.then(|| {
            peer_events::PeerEvents::new(state.clone(), id.clone(), connection_id.clone())
        });
        while setup.is_ok() {
            tokio::select! {
                _=shutdown_rx.changed()=>{close_code=(*shutdown_rx.borrow()).unwrap_or(1012);close_cause="requested_shutdown";break;},
                outgoing=receive.recv()=>match outgoing{
                    Some(Outbound::Message(message))=>{if send_json(&mut session,&message).await.is_err(){close_cause="write_failed";break}},
                    Some(Outbound::Reconcile)=>{
                        if state.hub.reconcile_daemon(&id,&connection_id).await.is_err(){close_code=1012;close_cause="reconciliation_failed";break;}
                    },
                    Some(Outbound::Reconnect)=>{close_code=1012;close_cause="notification_overflow";break;},
                    None=>break,
                },
                incoming=stream.next()=>match incoming{
                    Some(Ok(actix_ws::AggregatedMessage::Text(text)))=>{
                        let Ok(message)=serde_json::from_str::<ControlMessage>(&text)else{close_cause="invalid_message";break};
                        match message{
                            ControlMessage::Ping=>{last_pong=std::time::Instant::now();let _=send_json(&mut session,&ControlMessage::Pong).await;},
                            ControlMessage::Pong=>last_pong=std::time::Instant::now(),
                            ControlMessage::Response{id:request_id,result,error} if is_daemon=>{
                                let result=match error{
                                    Some(e)=>{
                                        tracing::warn!(
                                            registration_id = %id,
                                            request_id = %request_id,
                                            code = %e.code,
                                            reason = e.reason.as_deref(),
                                            "daemon RPC returned error"
                                        );
                                        Err(daemon_rpc_error(e))
                                    }
                                    None=>Ok(result.unwrap_or(Value::Null)),
                                };
                                state.hub.response(&id,&connection_id,&request_id,result).await;
                            },
                            ControlMessage::PeerEvent{peer_id,event} if is_daemon=>{
                                // A native error can contain large diagnostics. Reject
                                // that event without taking the whole Machine offline.
                                if crate::peers::events::admit(text.len(), &event) {
                                    peer_events.as_ref().expect("daemon owns signaling worker").push(peer_id, event);
                                }
                            },
                            _=>{close_cause="invalid_message";break},
                        }
                    },
                    Some(Ok(actix_ws::AggregatedMessage::Ping(bytes)))=>{last_pong=std::time::Instant::now();let _=session.pong(&bytes).await;},
                    Some(Ok(actix_ws::AggregatedMessage::Pong(_)))=>last_pong=std::time::Instant::now(),
                    _=>break,
                },
                _=heartbeat.tick()=>{
                    if last_pong.elapsed()>Duration::from_secs(60){close_cause="heartbeat_timeout";break}
                    if is_daemon && !state.hub.is_current(&id,&connection_id).await {close_code=1012;close_cause="route_replaced";break;}
                    let active=if is_daemon{state.store.machine(&id).await.map(|_|true)}else{state.store.session_is_active(&id).await};
                    match active {
                        Ok(true)=>{},
                        Ok(false)=>{close_code=4401;close_cause="session_inactive";break;},
                        Err(error)=>{close_code=store_failure_close(&error,if is_daemon{4403}else{4401});close_cause="authorization_check_failed";break;},
                    }
                    if is_daemon{
                        if state.hub.reconcile_daemon(&id,&connection_id).await.is_err(){close_code=1012;close_cause="reconciliation_failed";break;}
                        if let Err(error) = state.store.machine_seen(&id).await {
                            tracing::warn!(
                                registration_id = %id,
                                %error,
                                "failed to update daemon last_seen timestamp"
                            );
                        }
                    }
                    if session.ping(b"deskfleet").await.is_err(){close_cause="write_failed";break}
                }
            }
        }
        drop(peer_events);
        tracing::info!(
            registration_id = if is_daemon { Some(id.as_str()) } else { None },
            socket_kind = if is_daemon { "daemon" } else { "client" },
            close_code,
            close_cause,
            "control socket closed"
        );
        if is_daemon {
            if state.hub.remove_daemon(&id, &connection_id).await
                && let Some(team) = team
                && let Err(error) = state
                    .notify_team(
                        &team,
                        ControlMessage::Presence {
                            team_id: team.clone(),
                            machine_id: machine_id.expect("daemon identity has a Machine"),
                            online: false,
                        },
                    )
                    .await
            {
                tracing::warn!(
                    registration_id = %id,
                    team_id = %team,
                    %error,
                    "daemon disconnected but offline presence notification failed"
                );
            }
        } else {
            state.hub.remove_client(&id, &connection_id).await;
        }
        let _ = session.close(Some(close_reason(close_code))).await;
    });
    Ok(response)
}
async fn send_json(
    session: &mut actix_ws::Session,
    message: &ControlMessage,
) -> std::result::Result<(), ()> {
    let json = serde_json::to_string(message).map_err(|_| ())?;
    tokio::time::timeout(Duration::from_secs(30), session.text(json))
        .await
        .map_err(|_| ())?
        .map_err(|_| ())
}

/// Outcome of waiting for the first control frame before credentials are decided.
enum PreAuthOutcome {
    /// Invalid authenticate payload. Daemons treat 4401 as a permanent local logout.
    Reject,
    /// Handshake interrupted before a credential decision. Daemons must reconnect.
    Retry,
}

fn close_reason(code: u16) -> CloseReason {
    CloseReason {
        code: CloseCode::from(code),
        description: None,
    }
}

fn store_failure_close(error: &deskfleet_control_store::Error, revoked_code: u16) -> u16 {
    use deskfleet_control_store::Error;
    match error {
        Error::Unauthorized | Error::Forbidden | Error::NotFound => revoked_code,
        _ => 1012,
    }
}

/// Map the pre-authentication wait outcome to a WebSocket close code.
///
/// Only an authenticate text frame that fails validation is a credential rejection.
/// Timeouts and transport failures must return 1012 so a network blip cannot
/// permanently retire a still-valid machine credential.
fn pre_auth_close(outcome: PreAuthOutcome) -> u16 {
    match outcome {
        PreAuthOutcome::Reject => 4401,
        PreAuthOutcome::Retry => 1012,
    }
}

fn daemon_rpc_error(error: RpcError) -> ApiError {
    let mut failure = if error.code == "active_session_limit" {
        ApiError::new(
            actix_web::http::StatusCode::CONFLICT,
            "active_session_limit",
            error.message,
        )
    } else {
        ApiError::new(
            actix_web::http::StatusCode::UNPROCESSABLE_ENTITY,
            "daemon_error",
            error.message,
        )
    };
    if error.reason.as_deref().is_some_and(is_desktop_error_reason) {
        failure.reason = error.reason;
    }
    failure
}

#[cfg(test)]
mod tests {
    #[test]
    fn daemon_rpc_error_preserves_active_session_limit_and_desktop_reason() {
        let limit = super::daemon_rpc_error(super::RpcError {
            code: "active_session_limit".into(),
            message: "Team active Session allowance reached".into(),
            reason: None,
        });
        assert_eq!(limit.status, actix_web::http::StatusCode::CONFLICT);
        assert_eq!(limit.code, "active_session_limit");
        assert_eq!(limit.message, "Team active Session allowance reached");

        let desktop = super::daemon_rpc_error(super::RpcError {
            code: "operation_failed".into(),
            message: "Accessibility permission required".into(),
            reason: Some("accessibility".into()),
        });
        assert_eq!(
            desktop.status,
            actix_web::http::StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(desktop.code, "daemon_error");
        assert_eq!(desktop.reason.as_deref(), Some("accessibility"));
    }
    #[test]
    fn transient_storage_failure_does_not_revoke_existing_peer_access() {
        use deskfleet_control_store::Error;
        assert_eq!(super::store_failure_close(&Error::NotFound, 4403), 4403);
        assert_eq!(super::store_failure_close(&Error::Unauthorized, 4401), 4401);
        assert_eq!(
            super::store_failure_close(&Error::Invalid("temporary fixture failure"), 4403),
            1012
        );
    }

    #[test]
    fn interrupted_auth_handshake_retries_instead_of_revoking() {
        assert_eq!(
            super::pre_auth_close(super::PreAuthOutcome::Retry),
            1012,
            "network drop mid-hello must not use the daemon revocation close codes"
        );
        assert_eq!(
            super::pre_auth_close(super::PreAuthOutcome::Reject),
            4401,
            "invalid authenticate payload still rejects the credential"
        );
    }
}
