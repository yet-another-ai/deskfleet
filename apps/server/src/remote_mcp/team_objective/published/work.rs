//! Project active work independently of the coordinator's model turns. Only
//! assignment owners can see it. Worker links need live consent from the exact
//! registration that received the assignment, including after a reconnect.
use super::super::model::{Branch, Role};
use super::{ApiError, AppState, Objective, PeerActor, Result, Value, exchanges, json};
use deskfleet_control_store::session_exchanges::SessionExchange;
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Status {
    NeedsYou,
    Working,
    Planned,
    Reviewing,
    Waiting,
    Reported,
    Unverified,
    Unavailable,
    Stopping,
    Blocked,
    Completed,
    Stopped,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Worker {
    key: String,
    role: Role,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_kind: Option<InputKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Work {
    #[serde(skip_serializing_if = "Option::is_none")]
    objective_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<u32>,
    title: String,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocker: Option<String>,
    workers: Vec<Worker>,
    updated_at: i64,
}

fn label(text: &str) -> String {
    text.trim().chars().take(120).collect()
}

fn receipt_status(row: &SessionExchange) -> Status {
    if row.superseded_by.is_some() {
        return Status::Stopped;
    }
    if row.failure.is_some() || row.retained {
        return Status::Blocked;
    }
    if !row.returned {
        return Status::Waiting;
    }
    match row
        .answer
        .as_deref()
        .and_then(|a| serde_json::from_str::<Value>(a).ok())
    {
        // A terminal provider turn can also report failure or ask a question.
        // Only an accepted objective has a verified task-level completion.
        Some(result) if result["state"] == "completed" => Status::Reported,
        Some(result) if result["state"] == "cancelled" => Status::Stopped,
        _ => Status::Unverified,
    }
}

pub(in crate::remote_mcp::team_objective) fn reported(row: &SessionExchange) -> bool {
    receipt_status(row) == Status::Reported
}

fn branch_status(branch: &Branch, receipt: Option<&SessionExchange>) -> Status {
    if branch.stopped {
        return Status::Stopped;
    }
    let Some(current) = branch.current() else {
        return Status::Planned;
    };
    if current.evidence.is_some() {
        return Status::Completed;
    }
    if current.outcome.is_some() {
        return Status::Blocked;
    }
    match receipt.map(receipt_status) {
        Some(Status::Reported) => Status::Reviewing,
        Some(Status::Unverified) => Status::Blocked,
        Some(status) => status,
        None => Status::Planned,
    }
}

fn summary(work: &Work) -> Status {
    if work.objective_id.is_none() {
        return work.workers[0].status;
    }
    if matches!(
        work.status,
        Status::Stopping | Status::Stopped | Status::Completed
    ) {
        return work.status;
    }
    let has = |status| work.workers.iter().any(|w| w.status == status);
    if has(Status::NeedsYou) {
        Status::NeedsYou
    } else if has(Status::Stopping) {
        Status::Stopping
    } else if work.status == Status::Blocked || has(Status::Blocked) {
        Status::Blocked
    } else if has(Status::Unavailable) {
        Status::Unavailable
    } else if has(Status::Working) {
        Status::Working
    } else if work.status == Status::Reviewing || has(Status::Reviewing) {
        Status::Reviewing
    } else if has(Status::Waiting) {
        Status::Waiting
    } else {
        Status::Planned
    }
}

fn project_objective(
    row: &SessionExchange,
    receipts: &mut HashMap<String, SessionExchange>,
) -> Result<Work> {
    let objective = match &row.answer {
        Some(saved) => {
            serde_json::from_str::<Objective>(saved).map_err(|_| ApiError::internal())?
        }
        None => Objective::start(super::super::read(&row.binding["plan"])?)?,
    };
    let mut updated_at = row.updated_at;
    let mut workers = Vec::with_capacity(objective.branches.len());
    for branch in &objective.branches {
        // Invalidating an attempt fences new work, but does not prove that
        // its registration stopped the provider. Keep the pending receipt.
        let stopping =
            branch
                .stopped
                .then(|| {
                    branch.attempts.iter().rev().find(|a| {
                        matches!(a.stop_status.as_deref(), Some("pending" | "unconfirmed"))
                    })
                })
                .flatten();
        let request_id = stopping
            .or_else(|| branch.current())
            .map(|a| a.request_id.clone());
        let receipt = request_id.as_ref().and_then(|id| receipts.get(id));
        if let Some(receipt) = receipt {
            updated_at = updated_at.max(receipt.updated_at);
        }
        workers.push(Worker {
            key: branch.plan.key.clone(),
            role: branch.plan.role,
            status: if stopping.is_some() {
                Status::Stopping
            } else {
                branch_status(branch, receipt)
            },
            input_kind: None,
            request_id,
            machine_id: None,
            session_id: None,
        });
        // Retries and re-plans keep historical attempts. None are independent work.
        for attempt in &branch.attempts {
            receipts.remove(&attempt.request_id);
        }
    }
    let status = match objective.status() {
        "stopped" if workers.iter().any(|w| w.status == Status::Stopping) => Status::Stopping,
        "stopped" => Status::Stopped,
        "accepted" => Status::Completed,
        "blocked" => Status::Blocked,
        "awaiting_owner" => Status::Reviewing,
        _ => Status::Planned,
    };
    Ok(Work {
        objective_id: row.binding["objectiveId"].as_str().map(str::to_owned),
        revision: Some(objective.revision),
        title: label(&objective.criteria),
        status,
        // Only the coordinator's validation error belongs here. Worker
        // messages and evidence still require a live access check.
        blocker: objective.blocker.filter(|_| status == Status::Blocked),
        workers,
        updated_at,
    })
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum InputKind {
    Permission,
    Question,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveWorker {
    request_id: String,
    session_id: String,
    status: String,
    input_kind: Option<InputKind>,
}

async fn refresh_workers(
    state: &AppState,
    team: &str,
    actor: &PeerActor,
    registration: Option<&str>,
    session: &str,
    targets: &HashMap<String, String>,
    work: &mut [Work],
) -> Result<()> {
    if targets.is_empty() {
        return Ok(());
    }
    let machines = state.store.machines(&actor.user_id, team).await?;
    let mut source = json!({"teamId":team,"kind":"superAgent","sessionId":session});
    let mut principal = actor.clone();
    if let Some(registration) = registration {
        let Some(origin) = machines.iter().find(|reg| reg.id == registration) else {
            return Ok(());
        };
        source["machineId"] = json!(origin.machine_id);
        principal.source_machine =
            Some(json!({"id":origin.machine_id,"originId":origin.origin_id}));
    }
    let mut batches = HashMap::<&str, Vec<&str>>::new();
    for worker in work.iter().flat_map(|w| &w.workers) {
        if let Some(id) = worker.request_id.as_deref()
            && let Some(reg) = targets.get(id)
        {
            batches.entry(reg).or_default().push(id);
        }
    }
    let mut calls = Vec::new();
    for machine in &machines {
        let Some(requests) = batches.get(machine.id.as_str()) else {
            continue;
        };
        for chunk in requests.chunks(64) {
            let params = json!({"operation":"sessionAssignmentStatus","source":source,"arguments":{"requestIds":chunk}});
            let principal = principal.clone();
            calls.push(async move {
                let result = state
                    .hub
                    .request_with_timeout(
                        &machine.id,
                        "remoteMcp",
                        params,
                        Some(principal),
                        Duration::from_secs(3),
                        None,
                    )
                    .await;
                (machine, result)
            });
        }
    }
    let mut replies = stream::iter(calls).buffer_unordered(8);
    let mut links = HashMap::new();
    while let Some((machine, reply)) = replies.next().await {
        let reply = match reply {
            Ok(data) => data,
            Err(e)
                if exchanges::is_transient_worker_error(&e)
                    || exchanges::is_consent_or_auth_denial(&e) =>
            {
                continue;
            }
            Err(e) => return Err(e),
        };
        let Ok(rows) = serde_json::from_value::<Vec<LiveWorker>>(reply) else {
            continue;
        };
        for row in rows {
            if targets.get(&row.request_id) == Some(&machine.id) && !row.session_id.is_empty() {
                links.insert(row.request_id.clone(), (&machine.machine_id, row));
            }
        }
    }
    for worker in work.iter_mut().flat_map(|w| &mut w.workers) {
        let Some((machine, live)) = worker.request_id.as_ref().and_then(|id| links.get(id)) else {
            if worker.status == Status::Waiting {
                worker.status = Status::Unavailable;
            }
            continue;
        };
        worker.machine_id = Some((*machine).clone());
        worker.session_id = Some(live.session_id.clone());
        // The journal can confirm a live wait. Only the owner's result receipt
        // or acceptance can establish completion.
        if worker.status == Status::Waiting {
            worker.status = match live.status.as_str() {
                "needs_you" => {
                    worker.input_kind = live.input_kind;
                    Status::NeedsYou
                }
                "working" if worker.role == Role::Verify => Status::Reviewing,
                "working" => Status::Working,
                "blocked" => Status::Blocked,
                "stopped" => Status::Stopped,
                _ => Status::Waiting,
            };
        }
    }
    Ok(())
}

/// One card per objective or independent delegation. The owner's original
/// request and the worker's output stay in their respective conversations.
pub(crate) async fn published_work(
    state: &AppState,
    team: &str,
    actor: &PeerActor,
    registration: Option<&str>,
    session: &str,
) -> Result<Vec<Value>> {
    let owner = exchanges::conversation_key(registration, session);
    let mut receipts = HashMap::new();
    let mut confirmed_stops = HashSet::new();
    let mut targets = HashMap::new();
    let mut cursor = None;
    loop {
        let rows = state
            .store
            .session_exchanges(team, &actor.user_id, &owner, cursor.as_deref())
            .await?;
        let Some(last) = rows.last() else { break };
        cursor = Some(last.id.clone());
        for row in rows {
            if row.binding["kind"] == "assignmentStop" {
                if let Some(id) = row.binding["requestId"].as_str() {
                    confirmed_stops.insert(id.to_owned());
                }
                continue;
            }
            if row.binding["kind"] != "assignment" {
                continue;
            }
            let Some(id) = row.binding["requestId"].as_str() else {
                continue;
            };
            if let Some(reg) = row.binding["recipient"]["registrationId"].as_str() {
                targets.insert(id.to_owned(), reg.to_owned());
            }
            receipts.insert(id.to_owned(), row);
        }
    }
    let mut work = Vec::new();
    let mut cursor = None;
    loop {
        let rows = state
            .store
            .team_objectives(team, &actor.user_id, &owner, cursor.as_deref())
            .await?;
        let Some(last) = rows.last() else { break };
        cursor = Some(last.id.clone());
        for row in rows {
            work.push(project_objective(&row, &mut receipts)?);
        }
    }
    for (id, row) in receipts {
        let input = if row.binding["operation"] == "local" {
            &row.binding["input"]["localDispatch"]["arguments"]
        } else {
            &row.binding["input"]
        };
        let Some(prompt) = input["prompt"].as_str() else {
            continue;
        };
        let title = label(input["title"].as_str().unwrap_or(prompt));
        let status = if row.superseded_by.as_deref() == Some(row.id.as_str())
            && !confirmed_stops.contains(&id)
        {
            Status::Stopping
        } else {
            receipt_status(&row)
        };
        work.push(Work {
            objective_id: None,
            revision: None,
            blocker: None,
            workers: vec![Worker {
                key: label(input["provider"].as_str().unwrap_or("")),
                role: Role::Work,
                status,
                input_kind: None,
                request_id: Some(id),
                machine_id: None,
                session_id: None,
            }],
            title,
            status,
            updated_at: row.updated_at,
        });
    }
    work.sort_by_key(|w| std::cmp::Reverse(w.updated_at));
    let mut recent = 0;
    work.retain(|w| {
        if matches!(
            w.status,
            Status::Completed | Status::Stopped | Status::Reported | Status::Unverified
        ) {
            recent += 1;
            return recent <= 8;
        }
        true
    });
    refresh_workers(
        state,
        team,
        actor,
        registration,
        session,
        &targets,
        &mut work,
    )
    .await?;
    for task in &mut work {
        task.status = summary(task);
    }
    work.sort_by_key(|w| match w.status {
        Status::NeedsYou => 0,
        Status::Blocked | Status::Unavailable | Status::Stopping => 1,
        Status::Completed | Status::Stopped | Status::Reported | Status::Unverified => 3,
        _ => 2,
    });
    Ok(work.iter().map(|task| json!(task)).collect())
}
