//! Route Agent MCP requests from an authenticated Machine or hosted Session to a Team registration.
use crate::{
    AppState, auth,
    error::{ApiError, Result},
};
use actix_web::{HttpRequest, web};
use deskfleet_control_store::policies::MachineAction;
use deskfleet_protocol::control::{PeerActor, RemoteMcpOperation, RemoteMcpRequest};
use serde_json::{Value, json};
use std::time::Duration;

const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(5);

fn classify_discovery_error(err: &ApiError) -> (bool, &'static str) {
    match err.code.as_ref() {
        "daemon_timeout" => (true, "discovery_timeout"),
        "machine_offline" => (false, "offline"),
        "machine_busy" => (true, "machine_busy"),
        other => {
            tracing::warn!(
                code = other,
                status = err.status.as_u16(),
                "remote MCP discovery failed with unexpected error"
            );
            (true, "discovery_failed")
        }
    }
}

fn scheduling_summary(status: &Value) -> Value {
    let active_turns = status["activeTurnCount"].as_u64().unwrap_or(0);
    let busy_sessions = status["busySessionCount"].as_u64().unwrap_or(0);
    let active_terminals = status["activeTerminalCount"].as_u64().unwrap_or(0);
    let pending_permissions = status["pendingPermissionCount"].as_u64().unwrap_or(0);
    let cpu = status["system"]["cpuUsagePercent"].as_f64();
    let cpu_penalty = cpu.map_or(0, |pct| (pct.clamp(0.0, 100.0) / 10.0).round() as u64);
    let active_locks: Vec<String> = status["activeResourceLocks"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item["lock"].as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let busy_score = active_turns * 10
        + busy_sessions * 5
        + active_terminals * 2
        + pending_permissions * 3
        + (active_locks.len() as u64) * 8
        + cpu_penalty;
    let memory_available = match (
        status["system"]["memoryTotalBytes"].as_u64(),
        status["system"]["memoryUsedBytes"].as_u64(),
    ) {
        (Some(total), Some(used)) => Some(total.saturating_sub(used)),
        _ => None,
    };
    json!({
        "idle": active_turns == 0 && busy_sessions == 0 && active_locks.is_empty(),
        "busyScore": busy_score,
        "os": status["system"]["os"],
        "arch": status["system"]["arch"],
        "cpuUsagePercent": cpu,
        "memoryAvailableBytes": memory_available,
        "activeLocks": active_locks,
        "busyDirectoryWorkspaces": status["activeDirectoryWorkspaces"],
    })
}

mod exchanges;
pub(crate) mod scheduled_reports;
mod team_objective;
pub(crate) use team_objective::{
    StopWork, control_work, published_conclusions, published_work, stop_work,
};

#[cfg(test)]
mod tests;

pub async fn call(
    req: HttpRequest,
    state: web::Data<AppState>,
    body: web::Json<RemoteMcpRequest>,
) -> Result<web::Json<Value>> {
    let source = auth::machine(&req, &state).await?.machine;
    state
        .store
        .authorize_machine(&body.user_id, &source.id, MachineAction::Manage)
        .await?;
    let actor = PeerActor {
        kind: "user".into(),
        user_id: body.user_id.clone(),
        device_id: body.device_id.clone(),
        source_machine: Some(json!({"id": source.machine_id, "originId": source.origin_id})),
    };
    let super_agent = state
        .store
        .is_super_agent_machine_session(&source.id, &body.session_id)
        .await?;
    dispatch(
        &state,
        Source {
            login_id: None,
            team_id: &source.team_id,
            session_id: &body.session_id,
            machine_id: Some(&source.machine_id),
            super_agent,
        },
        actor,
        body.operation,
        body.machine_id.as_deref(),
        &body.arguments,
    )
    .await
}

#[derive(Clone, Copy)]
pub(crate) struct Source<'a> {
    pub login_id: Option<&'a str>,
    pub team_id: &'a str,
    pub session_id: &'a str,
    /// Hosted Super Agent Sessions have no source Machine.
    pub machine_id: Option<&'a str>,
    /// True for hosted Super Agent Sessions and registered BYOA Super Agent machine Sessions.
    pub super_agent: bool,
}

pub(crate) async fn dispatch(
    state: &web::Data<AppState>,
    source: Source<'_>,
    actor: PeerActor,
    operation: RemoteMcpOperation,
    machine_id: Option<&str>,
    arguments: &Value,
) -> Result<web::Json<Value>> {
    if actor.device_id.is_empty() || source.session_id.is_empty() || !arguments.is_object() {
        return Err(ApiError::bad("invalid Agent MCP delegation"));
    }
    if operation == RemoteMcpOperation::TeamObjective {
        return team_objective::handle(state, &source, &actor, arguments)
            .await
            .map(web::Json);
    }
    if matches!(
        operation,
        RemoteMcpOperation::SessionAsk
            | RemoteMcpOperation::SessionReply
            | RemoteMcpOperation::SessionWaits
            | RemoteMcpOperation::SessionResult
    ) {
        return exchanges::handle(state, &source, &actor, operation, machine_id, arguments)
            .await
            .map(web::Json);
    }
    dispatch_machine(
        state,
        source,
        actor,
        operation,
        machine_id,
        arguments,
        DispatchBinding::Direct,
    )
    .await
}

enum DispatchBinding<'a> {
    Direct,
    ReviewSource(&'a str),
    ExistingRegistration {
        id: &'a str,
        continued_from: Option<&'a str>,
    },
}

async fn dispatch_machine(
    state: &web::Data<AppState>,
    source: Source<'_>,
    actor: PeerActor,
    operation: RemoteMcpOperation,
    machine_id: Option<&str>,
    arguments: &Value,
    binding: DispatchBinding<'_>,
) -> Result<web::Json<Value>> {
    let source_context = match source.machine_id {
        Some(id) if source.super_agent => {
            json!({"teamId": source.team_id, "machineId": id, "kind": "superAgent", "sessionId": source.session_id})
        }
        Some(id) => {
            json!({"teamId": source.team_id, "machineId": id, "sessionId": source.session_id})
        }
        None => {
            json!({"teamId": source.team_id, "kind": "superAgent", "sessionId": source.session_id})
        }
    };
    if operation == RemoteMcpOperation::Machines {
        if machine_id.is_some() || arguments != &json!({}) {
            return Err(ApiError::bad(
                "machine discovery takes no target or arguments",
            ));
        }
        let machines = state.store.machines(&actor.user_id, source.team_id).await?;
        let mut routes = state
            .hub
            .machine_routes(
                &machines
                    .iter()
                    .map(|machine| machine.id.clone())
                    .collect::<Vec<_>>(),
            )
            .await?;
        // Ask each target for current host consent. Offline machines and denied targets
        // expose no cached catalog or conversation data to an Agent, only their public
        // availability status so coordinators can explain why a machine is unavailable.
        let mut unavailable = Vec::new();
        let mut pending = tokio::task::JoinSet::new();
        for mut machine in machines
            .into_iter()
            .filter(|machine| Some(machine.machine_id.as_str()) != source.machine_id)
        {
            let Some(route) = routes.remove(&machine.id) else {
                unavailable.push(json!({
                    "id": machine.machine_id,
                    "name": machine.name,
                    "online": false,
                    "reason": "offline",
                }));
                continue;
            };
            machine.online = true;
            let state = state.clone();
            let actor = actor.clone();
            let source_context = source_context.clone();
            pending.spawn(async move {
                let mut access = match state
                    .hub
                    .request_with_timeout(
                        &machine.id,
                        "remoteMcpDiscover",
                        source_context,
                        Some(actor),
                        DISCOVERY_TIMEOUT,
                        Some(route),
                    )
                    .await
                {
                    Ok(access) => access,
                    Err(err) => {
                        let (online, reason) = classify_discovery_error(&err);
                        return Err(json!({
                            "id": machine.machine_id,
                            "name": machine.name,
                            "online": online,
                            "reason": reason,
                        }));
                    }
                };
                if access["allowRead"] != true
                    && access["allowOperate"] != true
                    && access["allowPortForwarding"] != true
                    && access["allowSessions"] != true
                    && access["allowWorkspaces"] != true
                {
                    return Err(json!({
                        "id": machine.machine_id,
                        "name": machine.name,
                        "online": true,
                        "reason": "access_denied",
                    }));
                }
                let status = access.as_object_mut().and_then(|map| map.remove("status"));
                let mut entry = json!({"machine": machine.into_public(), "access": access});
                if let Some(status) = status {
                    entry["scheduling"] = scheduling_summary(&status);
                    entry["status"] = status;
                }
                Ok(entry)
            });
        }
        let mut available = Vec::new();
        while let Some(result) = pending.join_next().await {
            match result.map_err(|_| ApiError::internal())? {
                Ok(machine) => available.push(machine),
                Err(reason) => unavailable.push(reason),
            }
        }
        available.sort_by(|a, b| {
            a["machine"]["id"]
                .as_str()
                .cmp(&b["machine"]["id"].as_str())
        });
        unavailable.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        return Ok(web::Json(json!({
            "teamId": source.team_id,
            "machines": available,
            "unavailableMachines": unavailable,
        })));
    }
    let machine_id = machine_id
        .filter(|id| !id.is_empty())
        .ok_or_else(|| ApiError::bad("a target machine is required"))?;
    if Some(machine_id) == source.machine_id {
        return Err(ApiError::bad("select another machine"));
    }
    let action = if matches!(
        operation,
        RemoteMcpOperation::SessionCreate
            | RemoteMcpOperation::SessionSend
            | RemoteMcpOperation::SessionCancel
            | RemoteMcpOperation::SessionStop
            | RemoteMcpOperation::SessionArchive
            | RemoteMcpOperation::SessionRestore
            | RemoteMcpOperation::SessionFork
            | RemoteMcpOperation::SessionDelete
            | RemoteMcpOperation::SessionAnswer
            | RemoteMcpOperation::WorkspaceCreate
            | RemoteMcpOperation::WorkspaceUpdate
            | RemoteMcpOperation::WorkspaceDelete
            | RemoteMcpOperation::ScheduleCreate
            | RemoteMcpOperation::ScheduleUpdate
            | RemoteMcpOperation::ScheduleDelete
            | RemoteMcpOperation::ScheduleRun
            | RemoteMcpOperation::McpCall
            | RemoteMcpOperation::FilesWrite
            | RemoteMcpOperation::FilePeer
            | RemoteMcpOperation::PortForward
    ) {
        MachineAction::Manage
    } else {
        MachineAction::Read
    };
    let target = state
        .store
        .authorize_registration(&actor.user_id, source.team_id, machine_id, action)
        .await?;
    if let DispatchBinding::ExistingRegistration { id, .. } = &binding
        && *id != target.id
    {
        return Err(ApiError::forbidden());
    }
    if operation == RemoteMcpOperation::PortForward {
        return crate::peers::port_forward(state, actor, &source_context, &target, arguments).await;
    }
    if operation == RemoteMcpOperation::FilePeer {
        return crate::peers::file_peer(state, actor, &source_context, &target, arguments).await;
    }
    if operation == RemoteMcpOperation::SessionAnswer {
        exchanges::authorize_worker_answer(state, &source, &actor, &target, arguments).await?;
    }
    if matches!(
        operation,
        RemoteMcpOperation::SessionCreate | RemoteMcpOperation::SessionSend
    ) {
        exchanges::bind_assignment(
            state, &source, &actor, operation, &target, arguments, binding,
        )
        .await?;
    }
    let mut envelope =
        json!({"source": source_context, "operation": operation, "arguments": arguments});
    if operation == RemoteMcpOperation::ScheduleCreate
        && source.machine_id.is_none()
        && arguments["schedule"]["target"]["kind"] == "new"
        && arguments["schedule"]["target"]["context"] == "worktree"
    {
        envelope["scheduleSubscription"] =
            json!(scheduled_reports::bind(state, source, &actor, &target, arguments).await?);
    }
    let result = state
        .hub
        .request(&target.id, "remoteMcp", envelope, Some(actor))
        .await?;
    Ok(web::Json(result))
}
