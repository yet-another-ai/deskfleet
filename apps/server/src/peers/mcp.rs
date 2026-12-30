//! Session-scoped access to the same admitted, login-bound peers as the desktop.
use super::{
    Create, authorize_webrtc, close_peer, create_webrtc, create_webrtc_with_actions, signaling,
};
use crate::{
    AppState, auth,
    error::{ApiError, Result},
};
use actix_web::{HttpRequest, web};
use deskfleet_control_store::{AuthSession, MachineRegistration, policies::MachineAction};
use deskfleet_protocol::control::{PeerActor, PeerAuthorization, PeerTransport};
use serde::Deserialize;
use serde_json::{Value, json};

/// Agent RPCs can carry source attribution even on a login-owned peer.
/// Ports and files grants delegate the initiator role to a source Machine.
pub(crate) fn mcp_delegated_source(grant: &PeerAuthorization) -> Option<&str> {
    if grant.purpose != "ports" && grant.purpose != "files" {
        return None;
    }
    grant.actor.source_machine.as_ref()?.get("id")?.as_str()
}

pub(super) enum Caller<'a> {
    User(&'a HttpRequest),
    Agent {
        actor: &'a PeerActor,
        target: &'a MachineRegistration,
    },
}

impl Caller<'_> {
    pub(super) async fn login(&self, state: &AppState) -> Result<AuthSession> {
        match self {
            Self::User(req) => auth::user(req, state).await,
            Self::Agent { actor, target } => {
                // Login issuance sets device_id to the login ID. Never fall back to
                // another login for the same user after logout or device rotation.
                let login = state.store.delegated_login(&actor.device_id).await?;
                if login.user.id != actor.user_id || login.device_id != actor.device_id {
                    return Err(ApiError::forbidden());
                }
                source_registration(state, actor, &target.team_id).await?;
                Ok(login)
            }
        }
    }

    /// Neither the ordinary peer API nor another Session sharing this login
    /// may signal a delegated listener. The source includes its Session ID.
    pub(super) fn check(&self, grant: &PeerAuthorization) -> Result<()> {
        let allowed = match self {
            Self::User(_) => mcp_delegated_source(grant).is_none(),
            Self::Agent { actor, target } => {
                grant.transport == PeerTransport::Webrtc
                    && mcp_delegated_source(grant).is_some()
                    && delegated_actions(grant)
                    && grant.team_id == target.team_id
                    && grant.target_machine.id == target.machine_id
                    && grant.target_machine.origin_id == target.origin_id
                    && grant.target_machine.local_machine_id == target.local_machine_id
                    && grant.actor.user_id == actor.user_id
                    && grant.actor.device_id == actor.device_id
                    && grant.actor.source_machine == actor.source_machine
            }
        };
        if !allowed {
            return Err(ApiError::forbidden());
        }
        Ok(())
    }
}

fn delegated_actions(grant: &PeerAuthorization) -> bool {
    match grant.purpose.as_str() {
        "ports" => grant.actions == ["ports:forward"],
        "files" => {
            grant.actions.iter().any(|action| action == "files:read")
                && grant
                    .actions
                    .iter()
                    .all(|action| action == "files:read" || action == "files:write")
        }
        _ => false,
    }
}

async fn source_registration(
    state: &AppState,
    actor: &PeerActor,
    team_id: &str,
) -> Result<MachineRegistration> {
    let source = actor
        .source_machine
        .as_ref()
        .ok_or_else(ApiError::forbidden)?;
    let id = source["id"].as_str().ok_or_else(ApiError::forbidden)?;
    let machine = state
        .store
        .authorize_registration(&actor.user_id, team_id, id, MachineAction::Manage)
        .await?;
    if source["originId"] != machine.origin_id {
        return Err(ApiError::forbidden());
    }
    Ok(machine)
}

pub(super) async fn signal(
    state: &AppState,
    grant: &PeerAuthorization,
    event: Value,
) -> Result<()> {
    let source = source_registration(state, &grant.actor, &grant.team_id).await?;
    state
        .hub
        .request_with_timeout(
            &source.id,
            "peer.mcpEvent",
            json!({"peerId": grant.peer_id, "event": event}),
            None,
            std::time::Duration::from_secs(5),
            None,
        )
        .await?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Create {
        #[serde(default)]
        access: Option<String>,
    },
    Check {
        peer_id: String,
    },
    Offer {
        peer_id: String,
        sdp: String,
    },
    Candidate {
        peer_id: String,
        candidate: Value,
    },
    Close {
        peer_id: String,
    },
}

pub(crate) async fn port_forward(
    state: &AppState,
    mut actor: PeerActor,
    source: &Value,
    target: &MachineRegistration,
    arguments: &Value,
) -> Result<web::Json<Value>> {
    delegated_peer(state, &mut actor, source, target, arguments, "ports").await
}

pub(crate) async fn file_peer(
    state: &AppState,
    mut actor: PeerActor,
    source: &Value,
    target: &MachineRegistration,
    arguments: &Value,
) -> Result<web::Json<Value>> {
    delegated_peer(state, &mut actor, source, target, arguments, "files").await
}

async fn delegated_peer(
    state: &AppState,
    actor: &mut PeerActor,
    source: &Value,
    target: &MachineRegistration,
    arguments: &Value,
    purpose: &str,
) -> Result<web::Json<Value>> {
    let (consent_operation, invalid) = match purpose {
        "ports" => ("portForward", "invalid port signaling request"),
        "files" => ("filePeer", "invalid file signaling request"),
        _ => return Err(ApiError::bad("unsupported delegated peer purpose")),
    };
    let action = Action::deserialize(arguments).map_err(|_| ApiError::bad(invalid))?;
    let machine = actor
        .source_machine
        .as_mut()
        .ok_or_else(ApiError::forbidden)?;
    if machine["id"] != source["machineId"] || machine["id"] == target.machine_id {
        return Err(ApiError::forbidden());
    }
    machine["sessionId"] = source["sessionId"].clone();
    // Preserve Super Agent vs peer role so live consent rechecks match create.
    if let Some(kind) = source.get("kind") {
        machine["kind"] = kind.clone();
    }
    let caller = Caller::Agent { actor, target };
    match action {
        Action::Create { access } => {
            if purpose == "ports" && access.is_some() {
                return Err(ApiError::bad(invalid));
            }
            if purpose == "files"
                && access
                    .as_deref()
                    .is_some_and(|value| value != "read" && value != "write")
            {
                return Err(ApiError::bad(invalid));
            }
            // Check the login before contacting the target. Consent precedes
            // relay provisioning, and the target rechecks it on peer.offer.
            caller.login(state).await?;
            let mut consent_arguments = json!({});
            if purpose == "files"
                && let Some(access) = access.as_deref()
            {
                consent_arguments = json!({ "access": access });
            }
            let consent = state
                .hub
                .request(
                    &target.id,
                    "remoteMcp",
                    json!({"source": source, "operation": consent_operation, "arguments": consent_arguments}),
                    Some(actor.clone()),
                )
                .await?;
            if consent["allowed"] != true {
                return Err(ApiError::forbidden());
            }
            let create = Create {
                team_id: target.team_id.clone(),
                machine_id: target.machine_id.clone(),
                purpose: purpose.into(),
            };
            if purpose == "files" {
                let actions = file_actions(&consent, access.as_deref())?;
                create_webrtc_with_actions(&caller, state, &create, Some(actions)).await
            } else {
                create_webrtc(&caller, state, &create).await
            }
        }
        Action::Check { peer_id } => {
            // The HTTP grant can reach the source before an older WebSocket
            // snapshot. Resolve missing peers against the live grant.
            authorize_webrtc(&caller, state, &peer_id).await?;
            Ok(web::Json(json!({"active": true})))
        }
        Action::Offer { peer_id, sdp } => {
            signaling::offer_peer(
                &caller,
                state,
                &peer_id,
                &signaling::Offer {
                    sdp,
                    options: Value::Null,
                },
            )
            .await
        }
        Action::Candidate { peer_id, candidate } => {
            signaling::candidate_peer(&caller, state, &peer_id, candidate).await
        }
        Action::Close { peer_id } => close_peer(&caller, state, &peer_id).await,
    }
}

fn file_actions(consent: &Value, access: Option<&str>) -> Result<Vec<String>> {
    let read = consent["allowRead"] == true || consent["allowOperate"] == true;
    let write = consent["allowOperate"] == true;
    if !read {
        return Err(ApiError::forbidden());
    }
    let mut actions = vec!["files:read".into()];
    // Only grant write when the peer asked for it. A download must not carry
    // files:write or operate withdrawal would close a read-only transfer.
    if access == Some("write") {
        if !write {
            return Err(ApiError::forbidden());
        }
        actions.push("files:write".into());
    }
    Ok(actions)
}
