//! Stateless MCP Streamable HTTP endpoint for Eve's private DeskFleet connection.
use super::{
    AppState, HttpRequest, HttpResponse, Result, TeamAction, require_active_session,
    require_rollout, rollout_for_member, runtime, web,
};
use crate::{api, error::ApiError, remote_mcp};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use deskfleet_protocol::control::RemoteMcpOperation;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::LazyLock;

// Start with the shared stdio catalog, then apply hosted-only capabilities.
static TOOLS: LazyLock<Vec<Tool>> = LazyLock::new(|| {
    let entries: Vec<CatalogEntry> = serde_json::from_str(include_str!(
        "../../../../packages/mcp/src/remote-tools.json"
    ))
    .expect("valid bundled DeskFleet MCP tool catalog");
    let mut tools = Vec::new();
    for entry in entries {
        match entry {
            CatalogEntry::Tool(tool) => tools.push(tool),
            CatalogEntry::SessionLifecycle {
                session_lifecycle,
                remote_input_schema,
            } => {
                tools.extend(session_lifecycle.into_iter().map(|(action, tool)| Tool {
                    name: format!("deskfleet_remote_session_{action}"),
                    description: tool.remote_description,
                    operation: tool.operation,
                    input_schema: remote_input_schema.clone(),
                }));
            }
        }
    }
    // Hosted callers can bind the current human delivery and dispatch a stored
    // command by reference. A BYOA coordinator still runs its local commands.
    let objective = tools
        .iter_mut()
        .find(|tool| tool.operation == RemoteMcpOperation::TeamObjective)
        .expect("Team objective tool");
    objective.description = concat!(
        "Manage a Team objective. Create with objectiveId UUID, criteria, verbatim sharedConstraints ",
        "and ordered assignments. Each verify assignment depends on one implement assignment. ",
        "Use worktree for isolated Git work. Create and revise use the authenticated human message automatically. ",
        "Dispatch each ready command using only action=dispatch, objectiveId and the returned arguments.requestId. ",
        "Retry a lost receipt with the same dispatch. Advance on worker reports or reconnect. ",
        "Use report to inspect evidence, retry to reassign a blocked or failed branch by assignmentKey, ",
        "revise with expectedRevision and updated criteria and sharedConstraints, stop with expectedRevision to cancel, ",
        "list to find previous objectives. At awaiting_owner, accept with expectedRevision and conclusion. ",
        "Acceptance publishes the final answer directly in the conversation.",
    ).into();
    let properties = &mut objective.input_schema["properties"];
    properties
        .as_object_mut()
        .expect("objective properties")
        .remove("userRequest");
    properties["action"]["enum"]
        .as_array_mut()
        .expect("objective actions")
        .push(json!("dispatch"));
    properties["requestId"] = json!({"type":"string","format":"uuid","description":"For dispatch, use commands[i].arguments.requestId verbatim. Never invent one."});
    // Only the hosted gateway can bind chat notifications. Keep this option
    // out of the shared stdio catalog and expose it for both create and edit.
    let create = tools
        .iter_mut()
        .find(|t| t.operation == RemoteMcpOperation::ScheduleCreate)
        .expect("schedule create");
    let fields = &mut create.input_schema["properties"]["schedule"]["properties"];
    fields["notifyOn"] = json!({
        "type": "string",
        "enum": ["every_run", "exceptions_only"],
        "description": "Hosted new-worktree schedules only. Defaults to every_run. exceptions_only suppresses explicit worker successes. An edit affects future runs of an existing chat subscription."
    });
    let fields = fields.clone();
    let update = tools
        .iter_mut()
        .find(|t| t.operation == RemoteMcpOperation::ScheduleUpdate)
        .expect("schedule update");
    update.input_schema["properties"]["changes"]["properties"] = fields;
    tools
});

#[derive(Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
enum CatalogEntry {
    Tool(Tool),
    SessionLifecycle {
        session_lifecycle: BTreeMap<String, LifecycleTool>,
        remote_input_schema: Value,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LifecycleTool {
    operation: RemoteMcpOperation,
    remote_description: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Tool {
    name: String,
    description: String,
    input_schema: Value,
    #[serde(skip_serializing)]
    operation: RemoteMcpOperation,
}

#[derive(Deserialize)]
struct ForwardedPrincipal {
    current: Principal,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Principal {
    issuer: Option<String>,
    authenticator: String,
    principal_id: String,
    principal_type: String,
    attributes: Delegation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Delegation {
    #[serde(default)]
    pub(super) user_request_hash: Option<String>,
    #[serde(default)]
    pub(super) user_request_key: Option<String>,
    pub(super) login_id: String,
    pub(super) team_id: String,
    pub(super) session_id: String,
}

impl Delegation {
    fn require_human(&self) -> Result<()> {
        if self
            .user_request_hash
            .as_deref()
            .is_none_or(|hash| hash.trim().is_empty())
        {
            return Err(ApiError::forbidden());
        }
        Ok(())
    }

    fn source(&self) -> remote_mcp::Source<'_> {
        remote_mcp::Source {
            login_id: Some(&self.login_id),
            team_id: &self.team_id,
            session_id: &self.session_id,
            machine_id: None,
            super_agent: true,
        }
    }
}

fn current_caller(req: &HttpRequest) -> Result<Principal> {
    req.headers()
        .get("eve-forwarded-principal")
        .and_then(|v| URL_SAFE_NO_PAD.decode(v.as_bytes()).ok())
        .and_then(|bytes| serde_json::from_slice::<ForwardedPrincipal>(&bytes).ok())
        .map(|p| p.current)
        .filter(|p| p.authenticator == "deskfleet" && p.principal_type == "user")
        .ok_or_else(ApiError::unauthorized)
}

#[derive(Deserialize)]
struct Call {
    name: String,
    #[serde(default)]
    arguments: Map<String, Value>,
}

fn rpc_error(id: &Value, code: i32, message: &str) -> HttpResponse {
    HttpResponse::Ok()
        .json(json!({"jsonrpc":"2.0", "id":id, "error":{"code":code, "message":message}}))
}

pub(super) async fn handle(
    req: HttpRequest,
    state: web::Data<AppState>,
    body: web::Json<Value>,
) -> Result<HttpResponse> {
    runtime(&state)?.authenticate_service(&req)?;
    let id = &body["id"];
    let Some(method) = body["method"].as_str().filter(|_| body["jsonrpc"] == "2.0") else {
        return Ok(rpc_error(&Value::Null, -32600, "Invalid Request"));
    };
    if body.get("id").is_none() && method.starts_with("notifications/") {
        return Ok(HttpResponse::Accepted().finish());
    }
    if !id.is_string() && !id.is_number() {
        return Ok(rpc_error(&Value::Null, -32600, "Invalid request ID"));
    }
    let result = match method {
        "initialize" => {
            let version = body["params"]["protocolVersion"]
                .as_str()
                .filter(|v| matches!(*v, "2025-03-26" | "2025-06-18"))
                .unwrap_or("2025-11-25");
            json!({"protocolVersion":version,"capabilities":{"tools":{}},
                "serverInfo":{"name":"deskfleet","version":env!("CARGO_PKG_VERSION")}})
        }
        "ping" => json!({}),
        "deskfleet/work/control" => {
            let (login, scope) = authorize_principal(current_caller(&req)?, &state).await?;
            scope.require_human()?;
            remote_mcp::control_work(
                &state,
                &scope.source(),
                &api::actor(&login),
                &body["params"],
            )
            .await?
        }
        "deskfleet/work" => {
            let (login, scope) = authorize_principal(current_caller(&req)?, &state).await?;
            let work = remote_mcp::published_work(
                &state,
                &scope.team_id,
                &api::actor(&login),
                None,
                &scope.session_id,
            )
            .await?;
            json!({ "work": work })
        }
        "tools/list" => json!({"tools":&*TOOLS}),
        "tools/call" => return call_tool(&state, current_caller(&req)?, id, &body["params"]).await,
        _ => return Ok(rpc_error(id, -32601, "Method not found")),
    };
    Ok(HttpResponse::Ok().json(json!({"jsonrpc":"2.0","id":id,"result":result})))
}

pub(super) async fn authorize_caller(
    req: &HttpRequest,
    state: &AppState,
) -> Result<(super::AuthSession, Delegation)> {
    runtime(state)?.authenticate_service(req)?;
    authorize_principal(current_caller(req)?, state).await
}

async fn authorize_principal(
    caller: Principal,
    state: &AppState,
) -> Result<(super::AuthSession, Delegation)> {
    let mut scope = caller.attributes;
    if caller.issuer.as_deref() == Some("deskfleet-worker") {
        scope.user_request_hash = None;
        scope.user_request_key = None;
    }
    let login = state.store.delegated_login(&scope.login_id).await?;
    if login.user.id != caller.principal_id {
        return Err(ApiError::unauthorized());
    }
    require_rollout(
        rollout_for_member(&login, state, &scope.team_id, TeamAction::UseSuperAgent).await?,
    )?;
    require_active_session(state, &scope.team_id, &scope.session_id).await?;
    Ok((login, scope))
}

fn authorize_origin(operation: RemoteMcpOperation, human_proof: Option<&str>) -> Result<()> {
    // An automatic worker notification carries the original user's login.
    // Only the gateway can attest that the current delivery came from a person.
    if matches!(
        operation,
        RemoteMcpOperation::SessionCreate
            | RemoteMcpOperation::SessionSend
            | RemoteMcpOperation::SessionCancel
            | RemoteMcpOperation::SessionStop
            | RemoteMcpOperation::SessionArchive
            | RemoteMcpOperation::SessionRestore
            | RemoteMcpOperation::SessionDelete
            | RemoteMcpOperation::SessionFork
            | RemoteMcpOperation::ScheduleCreate
            | RemoteMcpOperation::ScheduleUpdate
            | RemoteMcpOperation::ScheduleDelete
            | RemoteMcpOperation::ScheduleRun
    ) && human_proof.is_none_or(|proof| proof.trim().is_empty())
    {
        return Err(ApiError::forbidden());
    }
    Ok(())
}

async fn call_tool(
    state: &web::Data<AppState>,
    caller: Principal,
    id: &Value,
    params: &Value,
) -> Result<HttpResponse> {
    let (login, scope) = authorize_principal(caller, state).await?;
    let Ok(mut call) = Call::deserialize(params) else {
        return Ok(rpc_error(id, -32602, "Invalid tool parameters"));
    };
    let Some(tool) = TOOLS.iter().find(|tool| tool.name == call.name) else {
        return Ok(rpc_error(id, -32602, "Unknown DeskFleet tool"));
    };
    authorize_origin(tool.operation, scope.user_request_hash.as_deref())?;
    let target = if tool.operation == RemoteMcpOperation::TeamObjective {
        // Automatic review and reconciliation use authorized stored commands.
        // Choosing a replacement or cancelling work needs a human delivery.
        if matches!(
            call.arguments.get("action").and_then(Value::as_str),
            Some("stop" | "retry")
        ) {
            scope.require_human()?;
        }
        // The retry machine is part of the plan, not an MCP relay address.
        if let Err(error) =
            super::human_input::bind(state, &login.user.id, &scope, &mut call.arguments).await
        {
            return Ok(HttpResponse::Ok().json(json!({"jsonrpc":"2.0","id":id,
                "result":{"isError":true,"content":[{"type":"text","text":error.message}]}})));
        }
        None
    } else {
        match call.arguments.remove("machineId") {
            Some(Value::String(machine_id)) => Some(machine_id),
            None => None,
            _ => return Ok(rpc_error(id, -32602, "Invalid machineId")),
        }
    };
    let source = scope.source();
    let result = match remote_mcp::dispatch(
        state,
        source,
        api::actor(&login),
        tool.operation,
        target.as_deref(),
        &Value::Object(call.arguments),
    )
    .await
    {
        Ok(result) if tool.operation == RemoteMcpOperation::McpCall => result.into_inner(),
        Ok(result) => json!({"content":[{"type":"text","text":result.into_inner().to_string()}]}),
        Err(error) => json!({"isError":true,"content":[{"type":"text","text":error.message}]}),
    };
    Ok(HttpResponse::Ok().json(json!({"jsonrpc":"2.0","id":id,"result":result})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_notifications_cannot_dispatch_or_cancel_direct_work_or_change_schedules() {
        for operation in [
            RemoteMcpOperation::SessionCreate,
            RemoteMcpOperation::SessionSend,
            RemoteMcpOperation::SessionCancel,
            RemoteMcpOperation::SessionStop,
            RemoteMcpOperation::SessionArchive,
            RemoteMcpOperation::SessionRestore,
            RemoteMcpOperation::SessionDelete,
            RemoteMcpOperation::SessionFork,
            RemoteMcpOperation::ScheduleCreate,
            RemoteMcpOperation::ScheduleUpdate,
            RemoteMcpOperation::ScheduleDelete,
            RemoteMcpOperation::ScheduleRun,
        ] {
            for proof in [None, Some(""), Some("  ")] {
                assert_eq!(authorize_origin(operation, proof).unwrap_err().status, 403);
            }
            assert!(authorize_origin(operation, Some("human-message-hash")).is_ok());
        }
        assert!(authorize_origin(RemoteMcpOperation::Schedules, None).is_ok());
        assert!(authorize_origin(RemoteMcpOperation::TeamObjective, None).is_ok());
    }

    #[test]
    fn hosted_objectives_bind_human_input_and_dispatch_by_request_id() {
        let tool = TOOLS
            .iter()
            .find(|tool| tool.operation == RemoteMcpOperation::TeamObjective)
            .unwrap();
        let fields = &tool.input_schema["properties"];
        assert!(fields.get("userRequest").is_none());
        assert!(fields.get("trustedUserRequestHash").is_none());
        assert_eq!(fields["requestId"]["format"], "uuid");
        assert!(
            fields["action"]["enum"]
                .as_array()
                .unwrap()
                .contains(&json!("dispatch"))
        );
        assert_eq!(fields["machineId"]["type"], "string");
    }

    #[test]
    fn bundled_remote_tools_parse_and_include_provider_configuration() {
        for (operation, key) in [
            (RemoteMcpOperation::ScheduleCreate, "schedule"),
            (RemoteMcpOperation::ScheduleUpdate, "changes"),
        ] {
            let schema = &TOOLS
                .iter()
                .find(|tool| tool.operation == operation)
                .unwrap()
                .input_schema;
            let fields = &schema["properties"][key]["properties"];
            assert!(fields["target"]["oneOf"].is_array());
            assert!(fields["trigger"]["oneOf"].is_array());
            assert_eq!(
                fields["notifyOn"]["enum"],
                json!(["every_run", "exceptions_only"])
            );
            assert!(
                schema["required"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("operationId"))
            );
        }
        let provider_config = TOOLS
            .iter()
            .find(|tool| tool.name == "deskfleet_remote_provider_configuration")
            .expect("deskfleet_remote_provider_configuration tool");
        assert_eq!(
            provider_config.operation,
            RemoteMcpOperation::ProviderConfiguration
        );
        let send = TOOLS
            .iter()
            .find(|tool| tool.name == "deskfleet_remote_session_send")
            .expect("deskfleet_remote_session_send tool");
        assert!(send.input_schema["properties"]["provider"].is_object());
        assert!(send.input_schema["properties"]["configuration"].is_object());
        for (action, expected) in [
            ("stop", RemoteMcpOperation::SessionStop),
            ("archive", RemoteMcpOperation::SessionArchive),
            ("restore", RemoteMcpOperation::SessionRestore),
            ("delete", RemoteMcpOperation::SessionDelete),
        ] {
            let name = format!("deskfleet_remote_session_{action}");
            let tool = TOOLS.iter().find(|tool| tool.name == name).unwrap();
            assert_eq!(tool.operation, expected);
            assert_eq!(
                tool.input_schema["required"],
                json!(["requestId", "machineId", "sessionId"])
            );
        }
    }
}
