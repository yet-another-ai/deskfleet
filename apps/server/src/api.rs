//! Team, machine management, catalog and synchronized history endpoints.
use crate::{
    AppState, auth,
    error::{ApiError, Result},
};
use actix_web::{HttpRequest, web};
use deskfleet_control_store::policies::MachineAction;
use deskfleet_protocol::control::{ControlMessage, PeerActor};
use serde::Deserialize;
use serde_json::{Value, json};

pub fn actor(auth: &deskfleet_control_store::AuthSession) -> PeerActor {
    PeerActor {
        kind: "user".into(),
        user_id: auth.user.id.clone(),
        device_id: auth.device_id.clone(),
        source_machine: None,
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Name {
    name: String,
}
pub async fn teams(req: HttpRequest, s: web::Data<AppState>) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    Ok(web::Json(json!(s.store.teams(&a.user.id).await?)))
}
pub async fn team_usage(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    Ok(web::Json(s.store.team_usage(&a.user.id, &p).await?))
}
pub async fn create_team(
    req: HttpRequest,
    s: web::Data<AppState>,
    b: web::Json<Name>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    Ok(web::Json(json!(
        s.store.create_team(&a.user.id, &b.name).await?
    )))
}
pub async fn rename_team(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
    b: web::Json<Name>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    Ok(web::Json(json!(
        s.store.rename_team(&a.user.id, &p, &b.name).await?
    )))
}
pub async fn delete_team(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    s.store.delete_team(&a.user.id, &p).await?;
    Ok(web::Json(json!({})))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ownership {
    user_id: String,
}
pub async fn transfer_ownership(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
    b: web::Json<Ownership>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    s.store
        .transfer_team_ownership(&a.user.id, &p, &b.user_id)
        .await?;
    Ok(web::Json(json!({})))
}
pub async fn members(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    Ok(web::Json(json!(s.store.members(&a.user.id, &p).await?)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Role {
    role: String,
}
pub async fn change_member(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String)>,
    b: web::Json<Role>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    s.store
        .change_member(&a.user.id, &p.0, &p.1, Some(&b.role))
        .await?;
    Ok(web::Json(json!({})))
}
pub async fn remove_member(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String)>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    s.store.change_member(&a.user.id, &p.0, &p.1, None).await?;
    let peers = s.store.revoke_member_peers(&p.0, &p.1).await?;
    s.hub.revoke(peers, "membership_removed").await?;
    Ok(web::Json(json!({})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Invite {
    email: String,
    role: String,
}
pub async fn invite(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
    b: web::Json<Invite>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    Ok(web::Json(
        s.store.invite(&a.user.id, &p, &b.email, &b.role).await?,
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Token {
    token: String,
}
pub async fn accept_invite(
    req: HttpRequest,
    s: web::Data<AppState>,
    b: web::Json<Token>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let team = match s
        .store
        .accept_invite_or_blocked_checkout(&a.user.id, &b.token)
        .await?
    {
        deskfleet_control_store::AcceptInviteResult::Accepted(team) => team,
        deskfleet_control_store::AcceptInviteResult::BlockedByOpenCheckout { team_id } => {
            s.billing
                .accept_invite_after_expiring_open_checkout(
                    &s.store, &team_id, &a.user.id, &b.token,
                )
                .await?
        }
    };
    Ok(web::Json(json!(team)))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Enrollment {
    name: String,
    origin_id: String,
    local_machine_id: String,
    identity_token: String,
    #[serde(default)]
    capabilities: Value,
}
pub async fn enroll(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
    b: web::Json<Enrollment>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let b = b.into_inner();
    let (m, t) = s
        .store
        .enroll(
            &a.user.id,
            &p,
            &b.name,
            &b.origin_id,
            &b.local_machine_id,
            b.capabilities,
            &b.identity_token,
        )
        .await?;
    if s.notify_team(
        &m.team_id,
        ControlMessage::MachinesChanged {
            team_id: m.team_id.clone(),
        },
    )
    .await
    .is_err()
    {
        // Enrollment committed; its plaintext credential is only returned here.
        tracing::warn!("machine enrolled but roster notification failed");
    }
    Ok(web::Json(json!({"machine":m.public(),"token":t})))
}
pub async fn machines(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<String>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let mut machines = s.store.machines(&a.user.id, &p).await?;
    let online = s
        .hub
        .online_machines(&machines.iter().map(|m| m.id.clone()).collect::<Vec<_>>())
        .await?;
    for m in &mut machines {
        m.online = online.contains(&m.id);
        crate::peers::advertise_mux(&mut m.capabilities);
    }
    Ok(web::Json(json!(
        machines
            .into_iter()
            .map(|m| m.into_public())
            .collect::<Vec<_>>()
    )))
}
pub async fn rename_machine(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String)>,
    b: web::Json<Name>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let registration = s
        .store
        .authorized_registration(&a.user.id, &p.0, &p.1)
        .await?;
    let mut m = s
        .store
        .rename_machine(&a.user.id, &registration.id, &b.name)
        .await?;
    m.online = match s.hub.online(&m.id).await {
        Ok(online) => online,
        Err(error) => {
            tracing::warn!(%error, registration_id = %m.id, "machine renamed but presence lookup failed");
            false
        }
    };
    // Open clients refetch the catalog, which carries the new name.
    s.notify_team(
        &m.team_id,
        ControlMessage::CatalogChanged {
            team_id: m.team_id.clone(),
            machine_id: m.machine_id.clone(),
            session_id: None,
        },
    )
    .await?;
    s.notify_team(
        &m.team_id,
        ControlMessage::MachinesChanged {
            team_id: m.team_id.clone(),
        },
    )
    .await?;
    Ok(web::Json(json!(m.public())))
}
pub async fn remove_machine(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String)>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let machine = s
        .store
        .authorized_registration(&a.user.id, &p.0, &p.1)
        .await?;
    s.store.revoke_machine(&a.user.id, &machine.id).await?;
    let peers = s.store.revoke_machine_peers(&machine).await?;
    s.hub.revoke(peers, "machine_removed").await?;
    s.hub.disconnect_machine(&machine.id).await?;
    s.notify_team(
        &machine.team_id,
        ControlMessage::MachinesChanged {
            team_id: machine.team_id.clone(),
        },
    )
    .await?;
    Ok(web::Json(json!({})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rpc {
    method: String,
    params: Value,
}
pub async fn rpc(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String)>,
    b: web::Json<Rpc>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let registration = s
        .store
        .authorize_registration(&a.user.id, &p.0, &p.1, MachineAction::Manage)
        .await?;
    if !deskfleet_protocol::control::MANAGEMENT_METHODS.contains(&b.method.as_str())
        || !b.params.is_object()
    {
        return Err(ApiError::bad("unsupported management method"));
    }
    let b = b.into_inner();
    Ok(web::Json(
        s.hub
            .request(&registration.id, &b.method, b.params, Some(actor(&a)))
            .await?,
    ))
}
pub async fn catalog(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String)>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let m = s
        .store
        .authorized_registration(&a.user.id, &p.0, &p.1)
        .await?;
    let mut catalog = s.store.catalog(&m.id).await?;
    // The Team's name for the machine replaces the hostname its daemon reports.
    if let Some(snapshot) = catalog["snapshot"].as_object_mut() {
        snapshot.insert("machineName".into(), m.name.into());
    }
    Ok(web::Json(catalog))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPage {
    session_id: Option<String>,
    #[serde(default)]
    sidebar: bool,
    #[serde(default)]
    after: i64,
    #[serde(default = "page_size")]
    limit: u32,
    #[serde(default = "all_archive_states")]
    archive_state: String,
}
fn all_archive_states() -> String {
    "all".into()
}
pub async fn sessions(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String)>,
    q: web::Query<SessionPage>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let registration = s
        .store
        .authorized_registration(&a.user.id, &p.0, &p.1)
        .await?;
    if q.sidebar {
        return Ok(web::Json(
            s.store
                .sidebar_sessions(
                    &registration.id,
                    q.session_id.as_deref(),
                    q.after,
                    q.limit,
                    &q.archive_state,
                )
                .await?,
        ));
    }
    if let Some(id) = &q.session_id {
        return Ok(web::Json(
            s.store.session_summary(&registration.id, id).await?,
        ));
    }
    Ok(web::Json(
        s.store
            .sessions(&registration.id, q.after, q.limit, &q.archive_state)
            .await?,
    ))
}
#[derive(Deserialize)]
pub struct SnapshotOptions {
    #[serde(default)]
    compact: bool,
}
pub async fn snapshot(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String, String)>,
    q: web::Query<SnapshotOptions>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let registration = s
        .store
        .authorized_registration(&a.user.id, &p.0, &p.1)
        .await?;
    Ok(web::Json(if q.compact {
        s.store.viewer_snapshot(&registration.id, &p.2).await?
    } else {
        s.store.session_snapshot(&registration.id, &p.2).await?
    }))
}

/// Centrally archive a Session when its owning Machine is offline so Team
/// active-session capacity is not pinned until reconnect or revoke.
pub async fn force_archive_session(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String, String)>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let registration = s
        .store
        .authorize_registration(&a.user.id, &p.0, &p.1, MachineAction::Manage)
        .await?;
    if s.hub.online(&registration.id).await? {
        return Err(ApiError::new(
            actix_web::http::StatusCode::CONFLICT,
            "machine_online",
            "archive through the online Machine instead",
        ));
    }
    let result = s
        .store
        .force_archive_session(&registration.id, &p.2)
        .await?;
    s.notify_team(
        &registration.team_id,
        ControlMessage::CatalogChanged {
            team_id: registration.team_id.clone(),
            machine_id: registration.machine_id.clone(),
            session_id: Some(p.2.clone()),
        },
    )
    .await?;
    Ok(web::Json(result))
}

/// Force-archive every unarchived Session and release stranded reservations on
/// an offline Machine without revoking the registration.
pub async fn force_release_machine_capacity(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String)>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let registration = s
        .store
        .authorize_registration(&a.user.id, &p.0, &p.1, MachineAction::Manage)
        .await?;
    if s.hub.online(&registration.id).await? {
        return Err(ApiError::new(
            actix_web::http::StatusCode::CONFLICT,
            "machine_online",
            "archive through the online Machine instead",
        ));
    }
    let result = s
        .store
        .force_release_machine_capacity(&registration.id)
        .await?;
    s.notify_team(
        &registration.team_id,
        ControlMessage::CatalogChanged {
            team_id: registration.team_id.clone(),
            machine_id: registration.machine_id.clone(),
            session_id: None,
        },
    )
    .await?;
    Ok(web::Json(result))
}
#[derive(Deserialize)]
pub struct Page {
    #[serde(default)]
    after: i64,
    #[serde(default = "page_size")]
    limit: u32,
    #[serde(default)]
    preview: bool,
    #[serde(rename = "contentPage")]
    content_page: Option<u32>,
    #[serde(default)]
    tail: bool,
}
fn page_size() -> u32 {
    200
}
pub async fn events(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String, String)>,
    q: web::Query<Page>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let registration = s
        .store
        .authorized_registration(&a.user.id, &p.0, &p.1)
        .await?;
    let page = if q.preview {
        s.store
            .preview_events(&registration.id, &p.2, q.after, q.limit)
            .await?
    } else if let Some(index) = q.content_page {
        s.store
            .viewer_events(&registration.id, &p.2, q.after, q.limit, index, q.tail)
            .await?
    } else {
        s.store
            .events(&registration.id, &p.2, q.after, q.limit)
            .await?
    };
    Ok(web::Json(page))
}
pub async fn commands(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String, String)>,
    q: web::Query<Page>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let registration = s
        .store
        .authorized_registration(&a.user.id, &p.0, &p.1)
        .await?;
    Ok(web::Json(
        s.store
            .commands(&registration.id, &p.2, q.after, q.limit)
            .await?,
    ))
}
pub async fn command(
    req: HttpRequest,
    s: web::Data<AppState>,
    p: web::Path<(String, String, String)>,
) -> Result<web::Json<Value>> {
    let a = auth::user(&req, &s).await?;
    let registration = s
        .store
        .authorized_registration(&a.user.id, &p.0, &p.1)
        .await?;
    Ok(web::Json(
        s.store.command_by_operation(&registration.id, &p.2).await?,
    ))
}
pub async fn daemon_me(req: HttpRequest, s: web::Data<AppState>) -> Result<web::Json<Value>> {
    let m = auth::machine(&req, &s).await?;
    Ok(web::Json(
        json!({"machine":m.machine.public(),"serverId":s.config.public_url}),
    ))
}

/// Terminals live on the daemon. Only its authenticated registration can
/// invalidate the list, and the server never needs shell metadata.
pub async fn terminals_changed(
    req: HttpRequest,
    s: web::Data<AppState>,
) -> Result<web::Json<Value>> {
    let machine = auth::machine(&req, &s).await?.machine;
    s.notify_team(
        &machine.team_id,
        ControlMessage::TerminalsChanged {
            team_id: machine.team_id.clone(),
            machine_id: machine.machine_id,
        },
    )
    .await?;
    Ok(web::Json(json!({})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DelegatedUser {
    user_id: String,
}

/// Recheck a durable user delegation against the enrolled machine's current Team.
/// Only the machine credential selects the target; the caller cannot choose another machine.
pub async fn authorize_delegation(
    req: HttpRequest,
    s: web::Data<AppState>,
    b: web::Json<DelegatedUser>,
) -> Result<web::Json<Value>> {
    let machine = auth::machine(&req, &s).await?;
    s.store
        .authorize_machine(&b.user_id, &machine.machine.id, MachineAction::Manage)
        .await?;
    Ok(web::Json(json!({"authorized": true})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Catalog {
    revision: String,
    #[serde(rename = "progressOrigin")]
    progress_origin: Option<String>,
    snapshot: Value,
    capabilities: Option<Value>,
    #[serde(default)]
    providers: Value,
}
pub async fn sync_catalog(
    req: HttpRequest,
    s: web::Data<AppState>,
    b: web::Json<Catalog>,
) -> Result<web::Json<Value>> {
    let m = auth::machine(&req, &s).await?;
    if b.snapshot["machineId"].as_str() != Some(m.machine.local_machine_id.as_str()) {
        return Err(ApiError::bad("catalog belongs to another local machine"));
    }
    let b = b.into_inner();
    if b.progress_origin
        .as_ref()
        .is_some_and(|origin| origin != &m.machine.origin_id)
    {
        return Err(ApiError::bad("catalog origin mismatch"));
    }
    if !s
        .store
        .save_machine_catalog(&m, &b.revision, b.snapshot, safe_providers(&b.providers))
        .await
        .map_err(auth::machine_auth_error)?
    {
        return Ok(web::Json(json!({"superseded": true})));
    }
    if let Some(capabilities) = b.capabilities {
        s.store
            .set_machine_capabilities(&m.machine.id, capabilities)
            .await?;
    }
    s.store.machine_seen(&m.machine.id).await?;
    s.notify_team(
        &m.machine.team_id,
        ControlMessage::CatalogChanged {
            team_id: m.machine.team_id.clone(),
            machine_id: m.machine.machine_id.clone(),
            session_id: None,
        },
    )
    .await?;
    if b.progress_origin.is_some() {
        return Ok(web::Json(
            json!({"progress":s.store.history_progress(&m).await?}),
        ));
    }
    Ok(web::Json(json!({})))
}
fn safe_providers(value: &Value) -> Value {
    let providers = value["providers"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|p| {
                    let mut safe = json!({"id":p["id"],"template":p["template"],"name":p["name"]});
                    if let Some(icon) = p.get("icon") {
                        safe["icon"] = icon.clone();
                    }
                    safe
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let templates = value["templates"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|p| json!({"id":p["id"],"name":p["name"]}))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut safe = json!({"templates":templates,"providers":providers});
    if let Some(updates) = value.get("updates").and_then(Value::as_object) {
        let safe_updates = updates
            .iter()
            .filter_map(|(id, item)| {
                let current = item.get("currentVersion")?.as_str()?;
                let latest = item.get("latestVersion")?.as_str()?;
                let status = item.get("status")?.as_str()?;
                if !matches!(status, "available" | "updating" | "error") {
                    return None;
                }
                let mut entry =
                    json!({"currentVersion": current, "latestVersion": latest, "status": status});
                if let Some(error) = item.get("error").and_then(Value::as_str) {
                    entry["error"] = error.into();
                }
                Some((id.clone(), entry))
            })
            .collect::<serde_json::Map<_, _>>();
        safe["updates"] = Value::Object(safe_updates);
    }
    safe
}

#[cfg(test)]
mod tests {
    use super::safe_providers;
    use serde_json::json;

    #[test]
    fn safe_providers_whitelists_updates_and_drops_secrets_or_invalid_statuses() {
        let cleaned = safe_providers(&json!({
            "templates": [{"id": "codex", "name": "Codex", "binaryPath": "/secret/path"}],
            "providers": [{"id": "p1", "template": "codex", "name": "Codex", "env": {"API_KEY": "secret"}}],
            "updates": {
                "codex": {"currentVersion": "0.160.0", "latestVersion": "0.167.2", "status": "error", "error": "exit 1", "binaryPath": "/leak"},
                "grok": {"currentVersion": "0.9.0", "latestVersion": "1.0.0", "status": "bogus"}
            }
        }));
        assert!(cleaned["providers"][0].get("env").is_none());
        assert_eq!(
            cleaned["updates"],
            json!({"codex": {"currentVersion": "0.160.0", "latestVersion": "0.167.2", "status": "error", "error": "exit 1"}})
        );
    }
}
