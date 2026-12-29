//! Route correlated waits and worker completions through authenticated Session addresses.
mod questions;

use super::{ApiError, AppState, MachineAction, PeerActor, RemoteMcpOperation, Result, Source};
use crate::cloud_agent;
use actix_web::web;
use deskfleet_control_store::{MachineRegistration, session_exchanges::SessionExchange};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Address {
    machine_id: Option<String>,
    registration_id: Option<String>,
    session_id: String,
    super_agent: bool,
}
impl Address {
    fn machine(m: &MachineRegistration, session: &str, super_agent: bool) -> Self {
        Self {
            machine_id: Some(m.machine_id.clone()),
            registration_id: Some(m.id.clone()),
            session_id: session.to_owned(),
            super_agent,
        }
    }
    fn key(&self) -> String {
        conversation_key(self.registration_id.as_deref(), &self.session_id)
    }
    fn source(&self, team: &str) -> Value {
        let mut value = json!({"teamId":team,"sessionId":self.session_id});
        if let Some(machine) = &self.machine_id {
            value["machineId"] = json!(machine);
        }
        if self.super_agent {
            value["kind"] = json!("superAgent");
        }
        value
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    owner: Address,
    recipient: Address,
    login_id: Option<String>,
    device_id: String,
    kind: String,
    operation: String,
    request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    review_objective: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    continued_from: Option<String>,
    input: Value,
}

fn field<'a>(args: &'a Value, name: &str) -> Result<&'a str> {
    args[name]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ApiError::bad(format!("missing {name}")))
}
fn text_field<'a>(args: &'a Value, name: &str) -> Result<&'a str> {
    field(args, name).and_then(|s| {
        if s.len() <= 128 * 1024 {
            Ok(s)
        } else {
            Err(ApiError::bad("collaboration message exceeds 128 KiB"))
        }
    })
}
fn request_id(args: &Value) -> Result<String> {
    uuid::Uuid::parse_str(field(args, "requestId")?)
        .map(|id| id.to_string())
        .map_err(|_| ApiError::bad("requestId must be a UUID"))
}
fn exchange_id(team: &str, user: &str, owner: &Address, id: &str) -> String {
    cloud_agent::hash(&["session-exchange", team, user, &owner.key(), id])
}

async fn source_address(
    state: &AppState,
    source: &Source<'_>,
    actor: &PeerActor,
) -> Result<Address> {
    if let Some(machine) = source.machine_id {
        let reg = state
            .store
            .authorize_registration(
                &actor.user_id,
                source.team_id,
                machine,
                MachineAction::Manage,
            )
            .await?;
        Ok(Address::machine(
            &reg,
            source.session_id,
            source.super_agent,
        ))
    } else {
        Ok(Address {
            machine_id: None,
            registration_id: None,
            session_id: source.session_id.into(),
            super_agent: true,
        })
    }
}

pub(super) fn conversation_key(registration: Option<&str>, session: &str) -> String {
    json!([registration, session]).to_string()
}

pub(super) async fn objective_owner(
    state: &AppState,
    source: &Source<'_>,
    actor: &PeerActor,
) -> Result<String> {
    Ok(source_address(state, source, actor).await?.key())
}

pub(super) fn assignment_id(team: &str, user: &str, owner_key: &str, request: &str) -> String {
    cloud_agent::hash(&["session-exchange", team, user, owner_key, request])
}

pub(super) fn answer_text(row: &SessionExchange) -> Result<Option<String>> {
    let Some(answer) = row.answer.as_ref() else {
        return Ok(None);
    };
    if row.binding["kind"] == "assignment" {
        let envelope = serde_json::from_str::<Value>(answer).map_err(|_| ApiError::internal())?;
        return Ok(Some(
            envelope["result"]
                .as_str()
                .ok_or_else(ApiError::internal)?
                .to_owned(),
        ));
    }
    Ok(Some(answer.clone()))
}

pub(super) fn is_transient_worker_error(err: &ApiError) -> bool {
    matches!(
        err.code.as_ref(),
        "machine_offline" | "machine_busy" | "daemon_timeout"
    )
}

pub(super) fn is_consent_or_auth_denial(err: &ApiError) -> bool {
    matches!(
        err.status,
        actix_web::http::StatusCode::UNAUTHORIZED
            | actix_web::http::StatusCode::FORBIDDEN
            | actix_web::http::StatusCode::NOT_FOUND
            | actix_web::http::StatusCode::CONFLICT
    ) || err.code == "daemon_error"
}

async fn bind(
    state: &AppState,
    team: &str,
    actor: &PeerActor,
    binding: &Binding,
) -> Result<SessionExchange> {
    let previous = binding.input["supersedesRequestId"]
        .as_str()
        .filter(|_| binding.kind == "assignment")
        .map(|id| exchange_id(team, &actor.user_id, &binding.owner, id));
    Ok(state
        .store
        .bind_session_exchange(
            team,
            &actor.user_id,
            &exchange_id(team, &actor.user_id, &binding.owner, &binding.request_id),
            deskfleet_control_store::session_exchanges::ExchangeAddresses {
                owner: &binding.owner.key(),
                recipient: &binding.recipient.key(),
            },
            &serde_json::to_value(binding).map_err(|_| ApiError::internal())?,
            previous.as_deref(),
        )
        .await?)
}

pub(super) async fn bind_assignment(
    state: &AppState,
    source: &Source<'_>,
    actor: &PeerActor,
    op: RemoteMcpOperation,
    target: &MachineRegistration,
    args: &Value,
    binding: super::DispatchBinding<'_>,
) -> Result<()> {
    let owner = source_address(state, source, actor).await?;
    let mut args = args.clone();
    for name in ["requestId", "supersedesRequestId"] {
        if let Some(value) = args.get_mut(name) {
            let id = uuid::Uuid::parse_str(value.as_str().unwrap_or_default())
                .map_err(|_| ApiError::bad(format!("{name} must be a UUID")))?;
            *value = json!(id.to_string());
        }
    }
    bind(
        state,
        source.team_id,
        actor,
        &Binding {
            owner,
            recipient: Address::machine(target, args["sessionId"].as_str().unwrap_or(""), false),
            login_id: source.login_id.map(String::from),
            device_id: actor.device_id.clone(),
            kind: "assignment".into(),
            operation: serde_json::to_value(op)
                .map_err(|_| ApiError::internal())?
                .as_str()
                .unwrap_or_default()
                .into(),
            request_id: request_id(&args)?,
            review_objective: match binding {
                super::DispatchBinding::ReviewSource(key) => Some(key.to_owned()),
                _ => None,
            },
            continued_from: match binding {
                super::DispatchBinding::ExistingRegistration { continued_from, .. } => {
                    continued_from.map(str::to_owned)
                }
                _ => None,
            },
            input: args,
        },
    )
    .await?;
    Ok(())
}

pub(super) async fn authorize_worker_answer(
    state: &AppState,
    source: &Source<'_>,
    actor: &PeerActor,
    target: &MachineRegistration,
    args: &Value,
) -> Result<()> {
    if !source.super_agent {
        return Err(ApiError::forbidden());
    }
    let owner = source_address(state, source, actor).await?;
    let request = uuid::Uuid::parse_str(field(args, "assignmentRequestId")?)
        .map_err(|_| ApiError::bad("assignmentRequestId must be a UUID"))?;
    let key = exchange_id(source.team_id, &actor.user_id, &owner, &request.to_string());
    let row = state
        .store
        .session_exchange(source.team_id, &actor.user_id, &key)
        .await?;
    let binding: Binding = serde_json::from_value(row.binding).map_err(|_| ApiError::internal())?;
    if binding.kind != "assignment"
        || binding.owner != owner
        || row.superseded_by.is_some()
        || binding.recipient.registration_id.as_deref() != Some(target.id.as_str())
        || (!binding.recipient.session_id.is_empty()
            && binding.recipient.session_id != field(args, "sessionId")?)
    {
        return Err(ApiError::forbidden());
    }
    Ok(())
}

/// Called for a verified standalone assignment or stored objective attempt. Fence
/// dispatch and owner wakes in the database, then ask the exact registration
/// to withdraw/cancel by the original creator's authenticated request ID.
pub(super) async fn stop_objective_assignment(
    state: &AppState,
    source: &Source<'_>,
    actor: &PeerActor,
    machine_id: &str,
    request: &str,
) -> Result<Value> {
    let owner = source_address(state, source, actor).await?;
    let target = state
        .store
        .authorize_registration(
            &actor.user_id,
            source.team_id,
            machine_id,
            MachineAction::Manage,
        )
        .await?;
    let recipient = Address::machine(&target, "", false);
    let tombstone = Binding {
        owner: owner.clone(),
        recipient: recipient.clone(),
        login_id: source.login_id.map(String::from),
        device_id: actor.device_id.clone(),
        kind: "assignment".into(),
        operation: "stopped".into(),
        request_id: request.to_owned(),
        review_objective: None,
        continued_from: None,
        input: json!({}),
    };
    let row = state
        .store
        .fence_objective_assignment(
            source.team_id,
            &actor.user_id,
            &exchange_id(source.team_id, &actor.user_id, &owner, request),
            deskfleet_control_store::session_exchanges::ExchangeAddresses {
                owner: &owner.key(),
                recipient: &recipient.key(),
            },
            &serde_json::to_value(tombstone).map_err(|_| ApiError::internal())?,
        )
        .await?;
    // Same-machine BYOA sends use the local MCP route and may already be in the
    // journal before their first result registers centrally.
    if row.binding["operation"] == "stopped" && source.machine_id != Some(machine_id) {
        return Ok(json!({"status":"not_dispatched"}));
    }
    let mut principal = actor.clone();
    let owner_registration = if owner.machine_id.is_some() {
        Some(registration(state, source.team_id, &actor.user_id, &owner).await?)
    } else {
        None
    };
    principal.source_machine = owner_registration
        .as_ref()
        .map(|reg| json!({"id":reg.machine_id,"originId":reg.origin_id}));
    let payload = json!({"operation":"sessionAssignmentStop","source":owner.source(source.team_id),"arguments":{"requestId":request}});
    // A BYOA return may already be in flight. Fence its origin journal as well,
    // so a stale result cannot submit a new conversation turn after confirmation.
    let origin = if let Some(reg) = owner_registration.filter(|reg| reg.id != target.id) {
        match state
            .hub
            .request(
                &reg.id,
                "remoteMcp",
                payload.clone(),
                Some(principal.clone()),
            )
            .await
        {
            Ok(_) => true,
            Err(error) if is_transient_worker_error(&error) || error.code == "daemon_error" => {
                tracing::warn!(
                    registration_id = %reg.id,
                    request_id = request,
                    code = %error.code,
                    "origin journal fence RPC failed during objective stop"
                );
                false
            }
            Err(error) => return Err(error),
        }
    } else {
        true
    };
    let receipt = match state
        .hub
        .request(&target.id, "remoteMcp", payload, Some(principal))
        .await
    {
        Ok(receipt) => Some(receipt),
        Err(error) if is_transient_worker_error(&error) || error.code == "daemon_error" => {
            tracing::warn!(
                registration_id = %target.id,
                request_id = request,
                code = %error.code,
                "target stop RPC failed during objective stop"
            );
            None
        }
        Err(error) => return Err(error),
    };
    Ok(if origin {
        receipt.unwrap_or_else(|| json!({"status":"unconfirmed"}))
    } else {
        json!({"status":"unconfirmed"})
    })
}

async fn registration(
    state: &AppState,
    team: &str,
    user: &str,
    addr: &Address,
) -> Result<MachineRegistration> {
    let id = addr.machine_id.as_deref().ok_or_else(ApiError::forbidden)?;
    let reg = state
        .store
        .authorize_registration(user, team, id, MachineAction::Manage)
        .await?;
    if Some(&reg.id) != addr.registration_id.as_ref() {
        return Err(ApiError::forbidden());
    }
    Ok(reg)
}

struct Delivery<'a> {
    team: &'a str,
    user: &'a str,
    binding: &'a Binding,
    from: &'a Address,
    to: &'a Address,
    proof: Option<Value>,
}
impl Delivery<'_> {
    async fn machine(&self, state: &AppState, receipt: &str, text: Option<&str>) -> Result<Value> {
        self.machine_within(state, receipt, text, None).await
    }
    async fn machine_within(
        &self,
        state: &AppState,
        receipt: &str,
        text: Option<&str>,
        timeout: Option<std::time::Duration>,
    ) -> Result<Value> {
        let reg = registration(state, self.team, self.user, self.to).await?;
        let source_machine = if self.from.machine_id.is_some() {
            let m = registration(state, self.team, self.user, self.from).await?;
            Some(json!({"id":m.machine_id,"originId":m.origin_id}))
        } else {
            None
        };
        let actor = PeerActor {
            kind: "user".into(),
            user_id: self.user.into(),
            device_id: self.binding.device_id.clone(),
            source_machine,
        };
        let to_owner = self.to.key() == self.binding.owner.key();
        let returning =
            self.proof.is_none() && (to_owner != (self.binding.operation == "askOwner"));
        let continue_input = if text.is_some() && to_owner {
            self.binding.input["waitContext"]["inputId"].as_str()
        } else {
            None
        };
        let assignment = (text.is_some() && self.binding.kind == "assignment")
            .then_some(&self.binding.request_id);
        let params = json!({
            "operation":"sessionExchangeDelivery",
            "source":self.from.source(self.team),
            "arguments":{
                "sessionId":self.to.session_id, "exchangeId":receipt, "text":text,
                "proof":self.proof, "returning":returning, "continueInputId":continue_input,
                "assignmentRequestId":assignment
            }
        });
        match timeout {
            Some(timeout) => {
                state
                    .hub
                    .request_with_timeout(&reg.id, "remoteMcp", params, Some(actor), timeout, None)
                    .await
            }
            None => {
                state
                    .hub
                    .request(&reg.id, "remoteMcp", params, Some(actor))
                    .await
            }
        }
    }
    async fn deliver(
        &self,
        state: &AppState,
        exchange_id: &str,
        receipt: &str,
        text: &str,
    ) -> Result<Value> {
        if self.to.machine_id.is_some() {
            self.machine(state, receipt, Some(text)).await
        } else {
            let login = self
                .binding
                .login_id
                .as_deref()
                .ok_or_else(ApiError::forbidden)?;
            let id = cloud_agent::deliver_worker_message(
                state,
                self.team,
                &self.to.session_id,
                cloud_agent::WorkerPrincipal {
                    user_id: self.user,
                    login_id: login,
                },
                exchange_id,
                receipt,
                text,
            )
            .await?;
            Ok(if let Some(id) = id {
                json!({"deliveryId":id})
            } else {
                json!({"retained":true})
            })
        }
    }
}

// Receipts are stable across re-delivery. The target journal and Eve channel
// serialize identical submissions while independent questions release independent waits.
async fn send(
    state: &AppState,
    team: &str,
    row: &SessionExchange,
    b: &Binding,
    worker: &Address,
    returning: bool,
    text: &str,
) -> Result<Value> {
    if (returning && row.returned) || (!returning && row.delivered) {
        return Ok(json!({"exchangeId":row.id,"status":"delivered"}));
    }
    let receipt = cloud_agent::hash(&[if returning { "answer" } else { "question" }, &row.id]);
    let (from, to) = if returning {
        (worker, &b.owner)
    } else {
        (&b.owner, worker)
    };
    let delivery = Delivery {
        team,
        user: &row.user_id,
        binding: b,
        from,
        to,
        proof: None,
    };
    let result = async {
        if returning && b.kind == "question" && worker.machine_id.is_some() {
            // The original recipient may since have withdrawn its consent to
            // collaboration. Recheck before transferring any answer to the owner.
            Delivery {
                from: &b.owner,
                to: worker,
                proof: None,
                ..delivery
            }
            .machine(state, &receipt, None)
            .await?;
        }
        if row.superseded_by.is_some() {
            return Ok(json!({"retained":true,"superseded":true}));
        }
        delivery.deliver(state, &row.id, &receipt, text).await
    }
    .await;
    let exchange_id = row.id.clone();
    state
        .store
        .finish_session_exchange(
            row,
            returning,
            result
                .as_ref()
                .is_ok_and(|receipt| receipt["retained"] == true),
            result.as_ref().err().map(|err| err.message.to_string()),
        )
        .await?;
    Ok(json!({"exchangeId":exchange_id,"delivery":result?}))
}

/// Read from the worker's original journal when its delivery holds only a tail.
pub(super) async fn report_page(
    state: &AppState,
    row: &SessionExchange,
    team: &str,
    actor: &PeerActor,
    worker: &Value,
    read: Value,
) -> Result<Value> {
    let binding: Binding =
        serde_json::from_value(row.binding.clone()).map_err(|_| ApiError::internal())?;
    let mut recipient = binding.recipient.clone();
    recipient.session_id = field(worker, "sessionId")?.into();
    let proof = json!({
        "requestId": binding.request_id, "inputId": worker["inputId"], "turnId": worker["turnId"],
        "answerReceiptId": worker["answerReceiptId"], "reportPage": read,
    });
    Delivery {
        team,
        user: &actor.user_id,
        binding: &binding,
        from: &binding.owner,
        to: &recipient,
        proof: Some(proof),
    }
    .machine(state, &row.id, None)
    .await
}

/// Collapse duplicate historical rows for the same worker conversation.
/// Availability is session-scoped, so the key includes the resolved session id.
/// Unreturned rows never RPC and stay unique so they cannot poison siblings.
pub(super) fn worker_probe_key(row: &SessionExchange) -> String {
    if !row.returned {
        return format!("pending:{}", row.id);
    }
    let mut session = row.binding["recipient"]["sessionId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    if session.is_empty()
        && let Some(answer) = row.answer.as_deref()
        && let Ok(result) = serde_json::from_str::<Value>(answer)
        && let Some(id) = result["worker"]["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty())
    {
        session = id.to_owned();
    }
    if let Some(registration) = row.binding["recipient"]["registrationId"]
        .as_str()
        .filter(|id| !id.is_empty())
    {
        return format!("reg:{registration}:sess:{session}");
    }
    if let Some(login) = row.binding["loginId"].as_str().filter(|id| !id.is_empty()) {
        return format!("cloud:{login}:sess:{session}");
    }
    row.id.clone()
}

#[derive(Clone)]
enum SharedProbe {
    Readable(bool),
    Failed {
        status: actix_web::http::StatusCode,
        code: &'static str,
        message: String,
    },
}

impl SharedProbe {
    fn from_result(result: Result<bool>) -> Self {
        match result {
            Ok(readable) => Self::Readable(readable),
            Err(err) => Self::Failed {
                status: err.status,
                code: match err.code.as_ref() {
                    "machine_offline" => "machine_offline",
                    "machine_busy" => "machine_busy",
                    "daemon_timeout" => "daemon_timeout",
                    "daemon_error" => "daemon_error",
                    "forbidden" => "forbidden",
                    "unauthorized" => "unauthorized",
                    "not_found" => "not_found",
                    "conflict" => "conflict",
                    _ => "internal",
                },
                message: err.message,
            },
        }
    }

    fn into_result(self) -> Result<bool> {
        match self {
            Self::Readable(readable) => Ok(readable),
            Self::Failed {
                status,
                code,
                message,
            } => Err(ApiError::new(status, code, message)),
        }
    }
}

/// Probe distinct worker registrations concurrently with the discovery timeout.
/// Results are keyed by exchange id; rows that share a probe key share one RPC.
pub(super) async fn probe_available_answers(
    state: &AppState,
    team: &str,
    actor: &PeerActor,
    rows: &[SessionExchange],
) -> Result<std::collections::HashMap<String, Result<bool>>> {
    use futures_util::{StreamExt, stream};
    use std::collections::HashMap;

    let mut representatives = HashMap::<String, SessionExchange>::new();
    let mut row_keys = Vec::with_capacity(rows.len());
    for row in rows {
        let key = worker_probe_key(row);
        row_keys.push((row.id.clone(), key.clone()));
        representatives.entry(key).or_insert_with(|| row.clone());
    }

    let probes = representatives.into_iter().map(|(key, row)| {
        let actor = actor.clone();
        async move {
            (
                key,
                SharedProbe::from_result(available_answer(state, team, &actor, &row).await),
            )
        }
    });
    let mut by_key = HashMap::with_capacity(row_keys.len());
    let mut replies = stream::iter(probes).buffer_unordered(8);
    while let Some((key, outcome)) = replies.next().await {
        by_key.insert(key, outcome);
    }

    let mut by_row = HashMap::with_capacity(rows.len());
    for (row_id, key) in row_keys {
        let outcome = by_key
            .get(&key)
            .cloned()
            .unwrap_or(SharedProbe::Readable(false))
            .into_result();
        by_row.insert(row_id, outcome);
    }
    Ok(by_row)
}

pub(super) async fn available_answer(
    state: &AppState,
    team: &str,
    actor: &PeerActor,
    row: &SessionExchange,
) -> Result<bool> {
    if !row.returned {
        return Ok(false);
    }
    let binding: Binding =
        serde_json::from_value(row.binding.clone()).map_err(|_| ApiError::internal())?;
    if binding.recipient.machine_id.is_none() {
        let Some(login) = binding.login_id.as_deref() else {
            return Ok(false);
        };
        return match cloud_agent::authorize_worker_conversation(
            state,
            team,
            &binding.recipient.session_id,
            cloud_agent::WorkerPrincipal {
                user_id: &actor.user_id,
                login_id: login,
            },
        )
        .await
        {
            Ok(_) => Ok(true),
            Err(err) if is_consent_or_auth_denial(&err) => Ok(false),
            Err(err) => Err(err),
        };
    }
    let mut recipient = binding.recipient.clone();
    if recipient.session_id.is_empty() {
        let answer = row.answer.as_deref().ok_or_else(ApiError::internal)?;
        let result: Value = serde_json::from_str(answer).map_err(|_| ApiError::internal())?;
        let id = result["worker"]["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(ApiError::internal)?;
        recipient.session_id = id.into();
    }
    let delivery = Delivery {
        team,
        user: &actor.user_id,
        binding: &binding,
        from: &binding.owner,
        to: &recipient,
        proof: None,
    };
    match delivery
        .machine_within(state, &row.id, None, Some(super::DISCOVERY_TIMEOUT))
        .await
    {
        Ok(_) => Ok(true),
        Err(err) if is_consent_or_auth_denial(&err) => Ok(false),
        Err(err) => Err(err),
    }
}

pub(super) async fn handle(
    state: &web::Data<AppState>,
    source: &Source<'_>,
    actor: &PeerActor,
    op: RemoteMcpOperation,
    machine_id: Option<&str>,
    args: &Value,
) -> Result<Value> {
    let team = source.team_id;
    let addr = source_address(state, source, actor).await?;
    match op {
        RemoteMcpOperation::SessionWaits => {
            let rows = state
                .store
                .session_exchanges(team, &actor.user_id, &addr.key(), args["before"].as_str())
                .await?;
            let candidates: Vec<_> = rows
                .into_iter()
                .filter(|row| {
                    row.binding["kind"] == "assignment" || row.binding["kind"] == "question"
                })
                .collect();
            let mut probes = probe_available_answers(state, team, actor, &candidates).await?;
            let mut waits = Vec::with_capacity(candidates.len());
            for row in candidates {
                let readable = match probes.remove(&row.id).unwrap_or(Ok(false)) {
                    Ok(readable) => readable,
                    Err(err) if is_transient_worker_error(&err) => false,
                    Err(err) => return Err(err),
                };
                let status = if row.superseded_by.as_deref() == Some(row.id.as_str()) {
                    "stopped"
                } else if row.superseded_by.is_some() {
                    "superseded"
                } else if row.failure.is_some() || (row.returned && !readable) {
                    "unavailable"
                } else if row.retained {
                    "retained"
                } else if row.returned {
                    "answered"
                } else if row.delivered {
                    "waiting"
                } else {
                    "pending"
                };
                let answer = if readable { answer_text(&row)? } else { None };
                waits.push(json!({"exchangeId":row.id,"requestId":row.binding["requestId"],"kind":row.binding["kind"],
                    "recipient":row.binding["recipient"],"question":row.binding["input"]["question"],"status":status,
                    "answer":answer,"error": row.failure}));
            }
            Ok(json!(waits))
        }
        RemoteMcpOperation::SessionAsk => {
            questions::ask(state, source, actor, addr, machine_id, args).await
        }
        RemoteMcpOperation::SessionReply => questions::reply(state, team, actor, &addr, args).await,
        RemoteMcpOperation::SessionResult => {
            // Only daemon journal recovery publishes this internal operation.
            // Cloud/remote returns require the binding captured before dispatch.
            if addr.machine_id.is_none() {
                return Err(ApiError::forbidden());
            }
            let owner_arg = &args["owner"];
            if owner_arg["teamId"].as_str().is_some_and(|t| t != team) {
                return Err(ApiError::forbidden());
            }
            let local = owner_arg.get("teamId").is_none();
            let owner_machine = if local {
                source.machine_id
            } else {
                owner_arg["machineId"].as_str()
            };
            let owner_src = Source {
                team_id: team,
                session_id: field(owner_arg, "sessionId")?,
                machine_id: owner_machine,
                super_agent: owner_machine.is_none(),
                login_id: None,
            };
            let owner = source_address(state, &owner_src, actor).await?;
            let id = request_id(args)?;
            let key = exchange_id(team, &actor.user_id, &owner, &id);
            let stopped_local = if local {
                match state
                    .store
                    .session_exchange(team, &actor.user_id, &key)
                    .await
                {
                    Ok(row) if row.superseded_by.is_some() => Some(row),
                    Ok(_) | Err(deskfleet_control_store::Error::NotFound) => None,
                    Err(err) => return Err(err.into()),
                }
            } else {
                None
            };
            let row = if let Some(stopped) = stopped_local {
                stopped
            } else if local {
                bind(
                    state,
                    team,
                    actor,
                    &Binding {
                        owner,
                        recipient: addr.clone(),
                        login_id: None,
                        device_id: actor.device_id.clone(),
                        kind: "assignment".into(),
                        operation: "local".into(),
                        request_id: id,
                        review_objective: None,
                        continued_from: None,
                        input: json!({"inputId":field(args,"inputId")?,"localDispatch":args["localDispatch"]}),
                    },
                )
                .await?
            } else {
                state
                    .store
                    .session_exchange(team, &actor.user_id, &key)
                    .await?
            };
            let b: Binding =
                serde_json::from_value(row.binding.clone()).map_err(|_| ApiError::internal())?;
            if b.kind != "assignment"
                || b.recipient.registration_id != addr.registration_id
                || (!b.recipient.session_id.is_empty() && b.recipient.session_id != addr.session_id)
            {
                return Err(ApiError::forbidden());
            }
            let input_id = field(args, "inputId")?;
            let turn_id = field(args, "turnId")?;
            if args.get("elicitationId").is_some() {
                if row.superseded_by.is_some() || row.answer.is_some() {
                    return Ok(json!({"retained":true}));
                }
                let elicitation = field(args, "elicitationId")?;
                let verify = Delivery {
                    team,
                    user: &actor.user_id,
                    binding: &b,
                    from: &b.owner,
                    to: &addr,
                    proof: Some(json!({
                        "requestId":b.request_id, "inputId":input_id, "turnId":turn_id, "elicitationId":elicitation,
                    })),
                };
                let form = verify.machine(state, &row.id, None).await?;
                let question = form["message"]
                    .as_str()
                    .ok_or_else(|| ApiError::bad("missing worker question"))?;
                let schema = form
                    .get("requestedSchema")
                    .filter(|s| s.is_object())
                    .ok_or_else(|| ApiError::bad("missing worker question schema"))?;
                let answer_tool = if local {
                    "deskfleet_session_answer"
                } else {
                    "deskfleet_remote_session_answer"
                };
                let machine = addr.machine_id.as_deref().ok_or_else(ApiError::forbidden)?;
                let session = &addr.session_id;
                let assignment = &b.request_id;
                let text = format!(
                    "Worker Session {session} is waiting for an answer in turn {turn_id}. To answer within the user's instructions, call {answer_tool} for machine {machine} with assignmentRequestId {assignment}, sessionId {session}, and elicitationId {elicitation}.\n\n{question}\nRequested fields: {schema}"
                );
                let receipt = cloud_agent::hash(&["elicitation", &row.id, elicitation]);
                // Keep the assignment open. The answer resumes this same provider
                // turn, which must still be able to publish its terminal result.
                return Delivery {
                    from: &addr,
                    to: &b.owner,
                    proof: None,
                    ..verify
                }
                .deliver(state, &row.id, &receipt, &text)
                .await;
            }
            let answer_receipt = args["answerReceiptId"].as_str();
            let waits = state
                .store
                .blocking_peer_waits(team, &actor.user_id, &addr.key(), input_id, turn_id)
                .await?;
            if waits.iter().any(|(question, asking_turn)| {
                asking_turn == turn_id
                    || answer_receipt != Some(cloud_agent::hash(&["answer", question]).as_str())
            }) {
                return Ok(json!({"status":"waiting","requestId":b.request_id}));
            }
            let outcome = text_field(args, "result")?;
            let mut proof = json!({"requestId":b.request_id,"inputId":input_id,"turnId":turn_id,"answerReceiptId":answer_receipt});
            if row.answer.is_none()
                && args["turnState"] == "completed"
                && outcome.contains("```deskfleet-result")
            {
                proof["checkCheckout"] = json!(true);
            }
            // Bind a result to the original input and its terminal turn, including callbacks
            // that arrive before a create receipt has returned to the coordinator.
            let verify = Delivery {
                team,
                user: &actor.user_id,
                binding: &b,
                from: &b.owner,
                to: &addr,
                proof: Some(proof),
            };
            let verified = match verify.machine(state, &row.id, None).await {
                Ok(verified) => verified,
                Err(error) => {
                    state
                        .store
                        .finish_session_exchange(&row, true, false, Some(error.message.to_string()))
                        .await?;
                    return Err(error);
                }
            };
            let mut envelope = json!({"worker":{"machineId":addr.machine_id, "registrationId":addr.registration_id,
                "sessionId":addr.session_id,"turnId":turn_id,"inputId":input_id,"history":args["history"],"answerReceiptId":answer_receipt},
                "state":args["turnState"],"result":outcome});
            // Only the host verifying this terminal turn can supply the commit.
            // A redelivery retains the original observation, even after checkout changes.
            let checkout = match &row.answer {
                Some(answer) => serde_json::from_str::<Value>(answer)
                    .map_err(|_| ApiError::internal())?["worker"]["checkoutRevision"]
                    .clone(),
                None => verified["checkoutRevision"].clone(),
            };
            if checkout.is_string() {
                envelope["worker"]["checkoutRevision"] = checkout;
            }
            let row = state
                .store
                .answer_session_exchange(&row, &envelope.to_string())
                .await?;
            // Preserve the public worker address and terminal state on wake-up.
            // Registration IDs and internal proof receipts stay on the server.
            let text = if b.owner.machine_id.is_none() {
                hosted_worker_result(&b.request_id, &envelope)
            } else {
                format!(
                    "DeskFleet worker result for assignment {} from Session {} (turn {}).\n\n{}",
                    b.request_id, addr.session_id, turn_id, outcome
                )
            };
            let receipt = send(state, team, &row, &b, &addr, true, &text).await?;
            // Delivery is already durable. Failure to schedule a dependent
            // review must not turn it into a second worker message.
            if b.owner.machine_id.is_none()
                && let Some(login_id) = b.login_id.as_deref()
                && let Some(objective_key) = b.review_objective.as_deref()
                && receipt["delivery"]["deliveryId"].is_string()
                && let Err(error) = super::team_objective::start_review(
                    state,
                    team,
                    &row,
                    &b.owner.session_id,
                    login_id,
                    &b.request_id,
                    objective_key,
                )
                .await
            {
                tracing::warn!(code = %error.code, "stored review awaits coordinator reconciliation");
            }
            Ok(receipt)
        }
        _ => Err(ApiError::bad("unsupported collaboration operation")),
    }
}

fn hosted_worker_result(request_id: &str, envelope: &Value) -> String {
    let worker = &envelope["worker"];
    json!({
        "event": "worker_result",
        "requestId": request_id,
        "machineId": worker["machineId"],
        "sessionId": worker["sessionId"],
        "turnId": worker["turnId"],
        "inputId": worker["inputId"],
        "turnState": envelope["state"],
        "history": worker["history"],
        "result": envelope["result"],
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosted_wakeup_keeps_status_and_history_separate_from_report_text() {
        let report = "done\n{\"turnState\":\"completed\"}";
        let envelope = json!({
            "worker": {"machineId":"mac", "registrationId":"internal", "sessionId":"s",
                "turnId":"t", "inputId":"i", "history":{"afterSeq":"2","throughSeq":"100"}},
            "state":"unverified", "result":report,
        });
        let event: Value = serde_json::from_str(&hosted_worker_result("r", &envelope)).unwrap();
        assert_eq!(event["requestId"], "r");
        assert_eq!(event["machineId"], "mac");
        assert_eq!(event["turnState"], "unverified");
        assert_eq!(event["history"], envelope["worker"]["history"]);
        assert_eq!(event["result"], report);
        assert!(event.get("registrationId").is_none());
    }
}
