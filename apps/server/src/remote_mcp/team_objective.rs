//! Durable planning for a hosted or machine-backed Team coordinator. Workers
//! remain registration-owned and are reached through existing Session MCP tools.
mod control;
pub(crate) use control::control_work;
mod dispatch;
mod follow_up;
pub(super) use follow_up::start_review;
mod model;
mod published;
mod stop;
pub(crate) use published::{published_conclusions, published_work};
pub(crate) use stop::{StopWork, stop_work};
mod sources;
#[cfg(test)]
mod tests;
use self::model::{Objective, Plan, RetryBranch, valid_constraints};
use super::{Source, exchanges};
use crate::{
    AppState, cloud_agent,
    error::{ApiError, Result},
};
use deskfleet_control_store::{Error as StoreError, team_objective::TEAM_OBJECTIVE};
use deskfleet_protocol::control::PeerActor;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

fn read<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T> {
    serde_json::from_value(v.clone())
        .map_err(|e| ApiError::bad(format!("Invalid objective parameters: {e}")))
}
fn string<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|x| !x.trim().is_empty())
        .ok_or_else(|| ApiError::bad(format!("Missing {k}")))
}
fn changed() -> ApiError {
    StoreError::Conflict("objective changed; inspect its current revision").into()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Revision {
    expected_revision: u32,
    user_request: String,
    criteria: String,
    shared_constraints: Vec<String>,
    #[serde(default)]
    retired_constraints: Vec<Retirement>,
    #[serde(default)]
    affected_assignments: Option<Vec<String>>,
}
#[derive(Deserialize)]
struct Retirement {
    constraint: String,
    instruction: String,
}
fn revise(obj: &mut Objective, v: &Value) -> Result<()> {
    let r: Revision = read(v)?;
    if obj.revision_edit.as_ref() == Some(v) {
        return Ok(());
    }
    if r.expected_revision != obj.revision {
        return Err(changed());
    }
    if obj.stopped || obj.conclusion.is_some() {
        return Err(ApiError::bad("A closed objective cannot be revised"));
    }
    if r.criteria.trim().is_empty() || !valid_constraints(&r.user_request, &r.shared_constraints) {
        return Err(ApiError::bad("Invalid criteria or shared user constraints"));
    }
    if let Some(affected) = &r.affected_assignments
        && (affected.is_empty()
            || affected
                .iter()
                .any(|key| !obj.branches.iter().any(|b| b.plan.key == *key)))
    {
        return Err(ApiError::bad(
            "affectedAssignments must name known assignment keys",
        ));
    }
    let mut invalidated: Option<std::collections::HashSet<String>> = r
        .affected_assignments
        .map(|keys| keys.into_iter().collect());
    if let Some(set) = &mut invalidated {
        for b in &obj.branches {
            if set.contains(&b.plan.key) || b.plan.depends_on.iter().any(|d| set.contains(d)) {
                set.insert(b.plan.key.clone());
            }
        }
        if obj.blocker.is_some() && obj.blocker_branch.is_none() && set.len() < obj.branches.len() {
            return Err(ApiError::bad(
                "This objective has an unscoped blocker; run a full revise (without affectedAssignments) to clear it",
            ));
        }
    }
    for retired in r.retired_constraints {
        if retired.instruction.trim().is_empty()
            || !r.user_request.contains(&retired.instruction)
            || !retired.instruction.contains(&retired.constraint)
            || !obj.shared_constraints.contains(&retired.constraint)
        {
            return Err(ApiError::bad(
                "Retire an existing constraint using the user's exact replacement instruction",
            ));
        }
        obj.shared_constraints.retain(|s| s != &retired.constraint);
    }
    for c in r.shared_constraints {
        if !obj.shared_constraints.contains(&c) {
            obj.shared_constraints.push(c)
        }
    }
    obj.revision_edit = Some(v.clone());
    obj.criteria = r.criteria;
    obj.revision += 1;
    for b in &mut obj.branches {
        let should_invalidate = invalidated
            .as_ref()
            .is_none_or(|set| set.contains(&b.plan.key));
        if should_invalidate && let Some(a) = b.attempts.last_mut() {
            a.invalidate();
        }
    }
    if invalidated.as_ref().is_none_or(|set| {
        set.len() == obj.branches.len()
            || obj
                .blocker_branch
                .as_deref()
                .is_some_and(|key| set.contains(key))
    }) {
        obj.blocker = None;
        obj.blocker_branch = None;
    }
    Ok(())
}

fn bound_command(command: &Value, binding: &Value) -> bool {
    let Some(tool) = command["tool"].as_str() else {
        return false;
    };
    let create = tool.ends_with("_session_create");
    let operation = if create {
        "sessionCreate"
    } else {
        "sessionSend"
    };
    let mut expected = command["arguments"].clone();
    let is_local = binding["operation"] == "local";
    let actual = if is_local {
        let local = &binding["input"]["localDispatch"];
        if local["method"]
            != if create {
                "_deskfleet/session/create"
            } else {
                "_deskfleet/input/submit"
            }
        {
            return false;
        }
        local["arguments"].clone()
    } else {
        if binding["operation"] != operation {
            return false;
        }
        binding["input"].clone()
    };
    expected.as_object_mut().unwrap().remove("machineId");
    actual == expected
}

async fn reconcile(
    state: &AppState,
    src: &Source<'_>,
    actor: &PeerActor,
    owner: &str,
    obj: &mut Objective,
    lookup: Option<&Value>,
) -> Result<Vec<Value>> {
    // Fetch exchanges first so availability probes can run concurrently without
    // changing the sequential blocker / outcome ordering below.
    let mut rows_by_request = std::collections::HashMap::new();
    for b in &obj.branches {
        for a in &b.attempts {
            if lookup
                .and_then(|q| q["reportId"].as_str())
                .is_some_and(|id| id != a.request_id)
            {
                continue;
            }
            let id = exchanges::assignment_id(src.team_id, &actor.user_id, owner, &a.request_id);
            let row = match state
                .store
                .session_exchange(src.team_id, &actor.user_id, &id)
                .await
            {
                Ok(row) => row,
                Err(StoreError::NotFound) => continue,
                Err(e) => return Err(e.into()),
            };
            if row.owner_key != owner {
                return Err(ApiError::forbidden());
            }
            rows_by_request.insert(a.request_id.clone(), row);
        }
    }
    let probe_rows: Vec<_> = rows_by_request
        .values()
        .filter(|row| row.returned && !row.retained)
        .cloned()
        .collect();
    let mut probes =
        exchanges::probe_available_answers(state, src.team_id, actor, &probe_rows).await?;
    let mut reports = vec![];
    let mut observed = vec![];
    for (i, b) in obj.branches.iter_mut().enumerate() {
        for a in &mut b.attempts {
            if lookup
                .and_then(|q| q["reportId"].as_str())
                .is_some_and(|id| id != a.request_id)
            {
                continue;
            }
            let Some(row) = rows_by_request.remove(&a.request_id) else {
                continue;
            };
            if row.binding["kind"] != "assignment"
                || row.binding["recipient"]["machineId"] != a.session_spec.machine_id
            {
                if a.active {
                    obj.blocker = Some(format!(
                        "Dispatch did not reach the assigned target for {}",
                        b.plan.key
                    ));
                    obj.blocker_branch = Some(b.plan.key.clone());
                }
                a.outcome = Some(json!({"status":"mismatched_target"}));
                continue;
            }
            if row.binding["operation"] == "stopped" && !a.active {
                a.outcome = Some(json!({"status":"withdrawn"}));
                continue;
            }
            if !a
                .command
                .as_ref()
                .is_some_and(|command| bound_command(command, &row.binding))
            {
                if a.active {
                    obj.blocker = Some(format!(
                        "Input did not match the authorized {} assignment",
                        b.plan.key
                    ));
                    obj.blocker_branch = Some(b.plan.key.clone());
                }
                a.outcome = Some(json!({"status":"mismatched_input"}));
                continue;
            }
            if row.superseded_by.is_some() || row.retained {
                a.outcome = Some(
                    json!({"status":if row.retained{"retained"}else{"superseded"},"hasReport":row.answer.is_some()}),
                );
            }
            if !row.returned || row.retained {
                continue;
            }
            let conversation_search = lookup.is_some_and(|args| {
                args["objectiveId"].as_str().is_none() && args["reportId"].as_str().is_none()
            });
            match probes.remove(&row.id).unwrap_or(Ok(false)) {
                Ok(true) => {}
                Ok(false) if lookup.is_some() => continue,
                Ok(false) => return Err(ApiError::forbidden()),
                Err(error)
                    if conversation_search && exchanges::is_transient_worker_error(&error) =>
                {
                    continue;
                }
                Err(error) => return Err(error),
            }
            let envelope: Value =
                serde_json::from_str(row.answer.as_deref().ok_or_else(ApiError::internal)?)
                    .map_err(|_| ApiError::internal())?;
            if envelope["worker"]["inputId"]
                .as_str()
                .is_none_or(str::is_empty)
                || envelope["worker"]["turnId"]
                    .as_str()
                    .is_none_or(str::is_empty)
                || (a.command.as_ref().is_some_and(|c| {
                    c["arguments"]["sessionId"].is_string()
                        && c["arguments"]["sessionId"] != envelope["worker"]["sessionId"]
                }))
            {
                if a.active {
                    obj.blocker =
                        Some("Returned result did not match the assigned worker input".into());
                    obj.blocker_branch = Some(b.plan.key.clone());
                }
                continue;
            }
            a.outcome = Some(
                json!({"state":envelope["state"],"worker":envelope["worker"],"superseded":row.superseded_by.is_some()}),
            );
            let mut report = json!({
                "reportId": a.request_id, "assignment": b.plan.key, "revision": a.revision,
                "worker": envelope["worker"], "text": envelope["result"],
            });
            if let Some(args) = lookup
                && envelope["worker"]["history"].is_object()
            {
                let query = args["query"].as_str().unwrap_or("").trim().to_lowercase();
                let terms =
                    if args["reportId"].is_string() || b.plan.key.eq_ignore_ascii_case(&query) {
                        vec![]
                    } else {
                        report_terms(&query)
                    };
                let conversation_search =
                    args["objectiveId"].as_str().is_none() && args["reportId"].as_str().is_none();
                let page = match exchanges::report_page(
                    state,
                    &row,
                    src.team_id,
                    actor,
                    &envelope["worker"],
                    json!({"terms":terms,"offset":args["offset"]}),
                )
                .await
                {
                    Ok(page) => page,
                    // One unavailable journal cannot hide independent, readable
                    // reports. Explicit reads preserve the target-specific error.
                    Err(_) if conversation_search => continue,
                    Err(error) => return Err(error),
                };
                if page["found"] != true {
                    continue;
                }
                report["journalPage"] = page;
            }
            reports.push(report);
            if row.superseded_by.is_none() && a.active && a.evidence.is_none() {
                observed.push((i, envelope));
            }
        }
    }
    for (i, envelope) in observed {
        obj.observe(i, &envelope)
    }
    Ok(reports)
}

fn report_terms(query: &str) -> Vec<&str> {
    match query {
        "second option" | "option two" | "option 2" | "第二个方案" => vec![
            "second option",
            "option two",
            "option 2",
            "2.",
            "2)",
            "方案二",
            "第二个方案",
        ],
        "" => vec![],
        _ => vec![query],
    }
}

fn report_view(reports: &[Value], args: &Value) -> Result<Value> {
    let id = args["reportId"].as_str();
    let query = args["query"].as_str().unwrap_or("").trim().to_lowercase();
    let terms = report_terms(&query);
    let matches: Vec<_> = reports
        .iter()
        .filter_map(|r| {
            if id.is_some_and(|id| r["reportId"] != id) {
                return None;
            }
            let text = r["text"].as_str()?;
            let lower = text.to_lowercase();
            let index = if id.is_some()
                || query.is_empty()
                || r["assignment"]
                    .as_str()
                    .is_some_and(|k| k.eq_ignore_ascii_case(&query))
            {
                0
            } else {
                terms.iter().filter_map(|term| lower.find(term)).min()?
            };
            Some((r, index))
        })
        .collect();
    if let [(r, index)] = matches.as_slice() {
        let text = r["text"].as_str().unwrap_or_default();
        let offset = args["offset"].as_u64().map_or_else(
            || {
                text.get(..*index)
                    .map_or(0, |s| s.chars().count())
                    .saturating_sub(100)
            },
            |n| usize::try_from(n).unwrap_or(usize::MAX),
        );
        let excerpt: String = text.chars().skip(offset).take(6000).collect();
        let end = offset.saturating_add(excerpt.chars().count());
        let next_offset = (end < text.chars().count()).then_some(end);
        return Ok(
            json!({"objectiveId":r["objectiveId"],"reportId":r["reportId"],"worker":r["worker"],"revision":r["revision"],"assignment":r["assignment"],
            "text":excerpt,"offset":offset,"nextOffset":next_offset}),
        );
    }
    let candidates: Vec<_> = matches
        .iter()
        .map(|(r, _)| {
            json!({
                "objectiveId": r["objectiveId"], "reportId": r["reportId"], "worker": r["worker"],
                "revision": r["revision"], "assignment": r["assignment"],
            })
        })
        .collect();
    Ok(json!({
        "status": if candidates.is_empty() { "not_found" } else { "clarify" },
        "candidates": candidates,
    }))
}

pub(super) async fn handle(
    state: &actix_web::web::Data<AppState>,
    src: &Source<'_>,
    actor: &PeerActor,
    args: &Value,
) -> Result<Value> {
    if !src.super_agent {
        return Err(ApiError::forbidden());
    }
    let owner = exchanges::objective_owner(state, src, actor).await?;
    let action = string(args, "action")?;
    if matches!(action, "create" | "revise") {
        let digest = cloud_agent::human_request_hash(string(args, "userRequest")?);
        if args["trustedUserRequestHash"].as_str() != Some(&digest) {
            return Err(ApiError::bad(
                "The objective must quote its authenticated human input exactly",
            ));
        }
    }
    if action == "report" {
        return sources::lookup(state, src, actor, &owner, args).await;
    }
    if action == "list" {
        let rows = state
            .store
            .team_objectives(src.team_id, &actor.user_id, &owner, args["before"].as_str())
            .await?;
        return Ok(json!(
            rows.iter()
                .map(|r| json!({"objectiveId":r.binding["objectiveId"],"cursor":r.id}))
                .collect::<Vec<_>>()
        ));
    }
    let id = Uuid::parse_str(string(args, "objectiveId")?)
        .map_err(|_| ApiError::bad("objectiveId must be a UUID"))?
        .to_string();
    let key = cloud_agent::hash(&["team-objective", src.team_id, &actor.user_id, &owner, &id]);
    let row = if action == "create" {
        let plan: Plan = read(args)?;
        Objective::start(plan.clone())?;
        state
            .store
            .bind_session_exchange(
                src.team_id,
                &actor.user_id,
                &key,
                deskfleet_control_store::session_exchanges::ExchangeAddresses {
                    owner: &owner,
                    recipient: TEAM_OBJECTIVE,
                },
                &json!({"kind":"objective","objectiveId":id,"plan":plan}),
                None,
            )
            .await?
    } else {
        state
            .store
            .session_exchange(src.team_id, &actor.user_id, &key)
            .await?
    };
    if row.owner_key != owner || row.recipient_key != TEAM_OBJECTIVE {
        return Err(ApiError::forbidden());
    }
    let mut obj = match &row.answer {
        Some(s) => serde_json::from_str(s).map_err(|_| ApiError::internal())?,
        None => Objective::start(read(&row.binding["plan"])?)?,
    };
    // Stopping does not require permission to reread historical worker evidence.
    // This path returns only cancellation receipts and no worker report content.
    if action != "stop" {
        reconcile(state, src, actor, &owner, &mut obj, None).await?;
    }
    let mut published = false;
    let mut stop_scope = None;
    match action {
        "create" | "advance" => {}
        // Only use commands from the durable revision. Scheduling here could
        // create a new attempt that the coordinator has never seen.
        "dispatch" => {
            return dispatch::stored_command(state, src, actor, &owner, &obj, args, &row.id).await;
        }
        "revise" => revise(&mut obj, args)?,
        "retry" => {
            let mut retry_args = args.clone();
            if let Some(map) = retry_args.as_object_mut() {
                map.remove("action");
                map.remove("objectiveId");
            }
            let retry: RetryBranch = read(&retry_args)?;
            obj.retry(retry)?;
        }
        "stop" => {
            if (src.machine_id.is_none() || args.get("expectedRevision").is_some())
                && args["expectedRevision"].as_u64() != Some(u64::from(obj.revision))
            {
                return Err(changed());
            }
            // A passive reconnect may retry only the already-fenced attempts
            // below. Calling stop(None) here would cancel unrelated branches.
            if args["resumeOnly"] != true {
                let key = args
                    .get("assignmentKey")
                    .map(|_| string(args, "assignmentKey"))
                    .transpose()?;
                stop_scope = Some(obj.stop(key)?);
            }
        }
        "accept" => {
            if args["expectedRevision"].as_u64() != Some(u64::from(obj.revision)) {
                return Err(changed());
            }
            let conclusion = string(args, "conclusion")?;
            if obj
                .conclusion
                .as_deref()
                .is_some_and(|prior| prior != conclusion)
            {
                return Err(ApiError::bad(
                    "A different conclusion was already published",
                ));
            }
            if obj.conclusion.is_none() {
                if obj.status() != "awaiting_owner" {
                    return Err(ApiError::bad(
                        "Required artifact and independent verification are outstanding",
                    ));
                }
                obj.accepted_at = Some(deskfleet_control_store::now_ms());
                obj.conclusion = Some(conclusion.into());
                published = true;
            }
        }
        _ => return Err(ApiError::bad("Unknown objective action")),
    }
    if action != "stop" || args["resumeOnly"] != true {
        obj.schedule();
        obj.bind_commands(src.machine_id);
    }
    if action != "stop" {
        sources::attach(state, src, actor, &owner, &mut obj).await?;
    }
    let next = serde_json::to_string(&obj).map_err(|_| ApiError::internal())?;
    let has_pending_stops = obj.branches.iter().any(|b| {
        b.attempts
            .iter()
            .any(|a| matches!(a.stop_status.as_deref(), Some("pending" | "unconfirmed")))
    });
    let prior = has_pending_stops.then(|| next.clone());
    if row.answer.as_ref() != Some(&next) && !state.store.update_team_objective(&row, next).await? {
        return Err(changed());
    }
    if let Some(prior) = prior {
        let mut changed_stop = false;
        for b in &mut obj.branches {
            for a in &mut b.attempts {
                if !matches!(a.stop_status.as_deref(), Some("pending" | "unconfirmed")) {
                    continue;
                }
                let stop = exchanges::stop_objective_assignment(
                    state,
                    src,
                    actor,
                    &a.session_spec.machine_id,
                    &a.request_id,
                )
                .await?;
                let status = stop["status"]
                    .as_str()
                    .filter(|s| matches!(*s, "stopped" | "finished" | "not_dispatched" | "pending"))
                    .unwrap_or("unconfirmed");
                if a.stop_status.as_deref() != Some(status) {
                    a.stop_status = Some(status.into());
                    changed_stop = true;
                }
            }
        }
        if changed_stop {
            let mut saved = row.clone();
            saved.answer = Some(prior);
            if !state
                .store
                .update_team_objective(
                    &saved,
                    serde_json::to_string(&obj).map_err(|_| ApiError::internal())?,
                )
                .await?
            {
                return Err(changed());
            }
        }
    }
    if action == "stop" {
        // Pending stops on other branches must not change this receipt.
        let pending = obj.branches.iter().any(|branch| {
            stop_scope
                .as_ref()
                .is_none_or(|keys| keys.contains(&branch.plan.key))
                && branch
                    .attempts
                    .iter()
                    .any(|a| matches!(a.stop_status.as_deref(), Some("pending" | "unconfirmed")))
        });
        let branches: Vec<_> = obj
            .branches
            .iter()
            .map(|b| {
                let attempts: Vec<_> = b.attempts.iter().map(|a| json!({
                "requestId": a.request_id, "revision": a.revision, "stopStatus": a.stop_status,
            })).collect();
                json!({"key": b.plan.key, "stopped": b.stopped, "attempts": attempts})
            })
            .collect();
        return Ok(json!({
            "objectiveId": id, "revision": obj.revision, "status": obj.status(),
            "newConclusion": false, "assignments": branches, "stopPending": pending,
        }));
    }
    let mut view = obj.view(&id);
    view["newConclusion"] = json!(published);
    Ok(view)
}
