//! Hosted follow-ups name work, never a model-supplied Machine or Session.
//! Recovery replays stored arguments. A new instruction has its own operation ID.
use super::super::{DispatchBinding, dispatch_machine};
use super::{
    ApiError, AppState, PeerActor, Result, Source, StopWork, Value, changed, exchanges, json, stop,
    stop_work,
};
use actix_web::web;
use deskfleet_control_store::policies::MachineAction;
use deskfleet_protocol::control::RemoteMcpOperation as Op;
use serde::Deserialize;
use std::time::Duration;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Control {
    Continue {
        request_id: Uuid,
        operation_id: Uuid,
        prompt: String,
    },
    Recover {
        request_id: Uuid,
    },
    Stop(Selection),
}

// Separate shapes reject a null or malformed branch instead of widening a stop.
#[derive(Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
enum Selection {
    Assignment {
        request_id: Uuid,
    },
    Branch {
        objective_id: Uuid,
        revision: u32,
        assignment_key: String,
    },
    Objective {
        objective_id: Uuid,
        revision: u32,
    },
}

async fn cancel(
    state: &web::Data<AppState>,
    source: &Source<'_>,
    actor: &PeerActor,
    selection: Selection,
) -> Result<Value> {
    let (id, revision, branch) = match selection {
        Selection::Assignment { request_id } => {
            let confirmed = stop_work(
                state,
                source,
                actor,
                StopWork::Assignment {
                    request_id,
                    resume_only: false,
                },
            )
            .await?;
            return Ok(
                json!({"requestId":request_id,"status":if confirmed {"stopped"} else {"stopping"}}),
            );
        }
        Selection::Objective {
            objective_id,
            revision,
        } => (objective_id, revision, None),
        Selection::Branch {
            objective_id,
            revision,
            assignment_key,
        } => (objective_id, revision, Some(assignment_key)),
    };
    let mut params = json!({"action":"stop","objectiveId":id,"expectedRevision":revision});
    let mut receipt = json!({"objectiveId":id,"revision":revision});
    if let Some(key) = branch {
        params["assignmentKey"] = json!(key);
        receipt["assignmentKey"] = json!(key);
    }
    let result = super::handle(state, source, actor, &params).await?;
    if result["status"] == "accepted" {
        return Err(changed());
    }
    receipt["status"] = json!(if result["stopPending"] == false {
        "stopped"
    } else {
        "stopping"
    });
    Ok(receipt)
}

async fn worker_session(
    state: &AppState,
    source: &Source<'_>,
    actor: &PeerActor,
    registration: &str,
    request: &str,
) -> Result<String> {
    let result = state
        .hub
        .request_with_timeout(
            registration,
            "remoteMcp",
            json!({"operation":"sessionAssignmentStatus",
            "source":{"kind":"superAgent","sessionId":source.session_id,"teamId":source.team_id},
            "arguments":{"requestIds":[request]}}),
            Some(actor.clone()),
            Duration::from_secs(3),
            None,
        )
        .await?;
    let Some([row]) = result.as_array().map(Vec::as_slice) else {
        return Err(ApiError::bad(
            "No confirmed worker. Check work_status before continuing.",
        ));
    };
    if row["requestId"] != request {
        return Err(ApiError::forbidden());
    }
    match row["status"].as_str() {
        Some("working" | "waiting") => Ok(super::string(row, "sessionId")?.to_owned()),
        Some("needs_you") => Err(ApiError::bad(
            "Resolve the worker's pending question or permission first.",
        )),
        _ => Err(ApiError::bad("Worker cannot continue. Check work_status.")),
    }
}

pub(crate) async fn control_work(
    state: &web::Data<AppState>,
    source: &Source<'_>,
    actor: &PeerActor,
    params: &Value,
) -> Result<Value> {
    let control = Control::deserialize(params)
        .map_err(|_| ApiError::bad("Invalid task control parameters"))?;
    let (mut prior, mut follow) = match control {
        Control::Stop(target) => return cancel(state, source, actor, target).await,
        Control::Recover { request_id } => (request_id, None),
        Control::Continue {
            request_id,
            operation_id,
            prompt,
        } => {
            if request_id == operation_id || prompt.trim().is_empty() {
                return Err(ApiError::bad(
                    "A follow-up requires a new operation ID and an instruction",
                ));
            }
            (request_id, Some((operation_id, prompt)))
        }
    };
    let owner = exchanges::objective_owner(state, source, actor).await?;
    let team = source.team_id;
    let user = &actor.user_id;
    if let Some((id, prompt)) = &follow {
        // The first bind gives this input its own lifetime. A retry after a
        // lost reply must not depend on the parent's current fence or turn.
        let key = exchanges::assignment_id(team, user, &owner, &id.to_string());
        match state.store.session_exchange(team, user, &key).await {
            Ok(bound) => {
                let parent = exchanges::assignment_id(team, user, &owner, &prior.to_string());
                if bound.binding["continuedFrom"] != parent
                    || bound.binding["operation"] != "sessionSend"
                    || bound.binding["input"]["prompt"] != prompt.as_str()
                {
                    return Err(super::StoreError::Conflict(
                        "follow-up ID already bound to another task or instruction",
                    )
                    .into());
                }
                prior = *id;
                follow = None;
            }
            Err(super::StoreError::NotFound) => {}
            Err(error) => return Err(error.into()),
        }
    }
    let request = prior.to_string();
    let row = stop::standalone(state, team, user, &owner, &request).await?;
    if row.superseded_by.is_some()
        || row.binding["input"]["prompt"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
    {
        return Err(ApiError::bad(
            "This assignment cannot be continued or recovered",
        ));
    }
    let recipient = &row.binding["recipient"];
    let machine = super::string(recipient, "machineId")?;
    let registration = super::string(recipient, "registrationId")?;
    let target = state
        .store
        .authorize_registration(
            &actor.user_id,
            source.team_id,
            machine,
            MachineAction::Manage,
        )
        .await?;
    if target.id != registration {
        return Err(ApiError::forbidden());
    }
    let (operation, input, id, continued_from) = if let Some((id, prompt)) = follow {
        // A create binding has no Session ID until the Machine journals it.
        let session = worker_session(state, source, actor, registration, &request).await?;
        if recipient["sessionId"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s != session)
        {
            return Err(ApiError::forbidden());
        }
        (
            Op::SessionSend,
            json!({"requestId":id,"sessionId":session,"prompt":prompt}),
            id,
            Some(row.id.as_str()),
        )
    } else {
        if row.returned || row.answer.is_some() {
            let status = if super::published::reported(&row) {
                "reported"
            } else {
                "unconfirmed"
            };
            return Ok(json!({"requestId":prior,"status":status}));
        }
        // The callback stays bound to the original login even when a different
        // device requests recovery. Do not start work that cannot report back.
        let login_id = super::string(&row.binding, "loginId")?;
        if source.login_id != Some(login_id) {
            use crate::cloud_agent::{WorkerPrincipal, authorize_worker_conversation};
            authorize_worker_conversation(
                state,
                source.team_id,
                source.session_id,
                WorkerPrincipal {
                    user_id: &actor.user_id,
                    login_id,
                },
            )
            .await?;
        }
        let op = match row.binding["operation"].as_str() {
            Some("sessionCreate") => Op::SessionCreate,
            Some("sessionSend") => Op::SessionSend,
            _ => return Err(ApiError::forbidden()),
        };
        (
            op,
            row.binding["input"].clone(),
            prior,
            row.binding["continuedFrom"].as_str(),
        )
    };
    // Re-check registration and re-bind at dispatch time. In particular, a
    // replacement registration of the same physical Machine is not this target.
    let result = dispatch_machine(
        state,
        *source,
        actor.clone(),
        operation,
        Some(machine),
        &input,
        DispatchBinding::ExistingRegistration {
            id: registration,
            continued_from,
        },
    )
    .await;
    let uncertain = || json!({"requestId":id,"status":"unconfirmed"});
    let result = match result {
        Ok(value) => value.into_inner(),
        Err(error) if exchanges::is_transient_worker_error(&error) => return Ok(uncertain()),
        Err(error) => return Err(error),
    };
    // Never expose a full Session snapshot, its original prompt or worker output.
    let receipt = result.get("delegationReceipt").unwrap_or(&result);
    let Some(session) = receipt["sessionId"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(uncertain());
    };
    if input["sessionId"]
        .as_str()
        .is_some_and(|expected| expected != session)
        || result["session"]["id"]
            .as_str()
            .is_some_and(|expected| expected != session)
        || receipt["inputId"].as_str().is_none_or(str::is_empty)
    {
        return Ok(uncertain());
    }
    Ok(
        json!({"requestId":id,"status":"submitted","machineId":machine,"sessionId":session,"inputId":receipt["inputId"]}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_branch_or_mixed_identifiers_never_widen_a_stop() {
        let id = Uuid::new_v4();
        let mut params = json!({"action":"stop","objectiveId":id,"revision":1});
        assert!(Control::deserialize(&params).is_ok());
        for key in [json!(null), json!(4), json!({})] {
            params["assignmentKey"] = key;
            assert!(Control::deserialize(&params).is_err());
        }
        params["assignmentKey"] = json!("code");
        assert!(Control::deserialize(&params).is_ok());
        params["requestId"] = json!(id);
        assert!(Control::deserialize(&params).is_err());
        for action in ["recover", "continue", "stop"] {
            let mut args = json!({"action":action,"requestId":id});
            if action == "continue" {
                args["operationId"] = json!(Uuid::new_v4());
                args["prompt"] = json!("Run tests");
            }
            assert!(Control::deserialize(&args).is_ok());
            args["machineId"] = json!("another");
            assert!(Control::deserialize(&args).is_err());
        }
    }
}
