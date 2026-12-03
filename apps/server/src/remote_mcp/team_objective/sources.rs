use super::{
    ApiError, AppState, PeerActor, Result, Source, TEAM_OBJECTIVE, exchanges,
    model::{Objective, ReportSource},
};
use crate::cloud_agent;
use serde_json::{Value, json};

/// Resolve against the same authenticated conversation, then reauthorize the
/// source worker. A report ID from another owner cannot grant access.
async fn excerpt(
    state: &AppState,
    src: &Source<'_>,
    actor: &PeerActor,
    owner: &str,
    reference: &ReportSource,
) -> Result<Value> {
    let key = cloud_agent::hash(&[
        "team-objective",
        src.team_id,
        &actor.user_id,
        owner,
        &reference.objective_id.to_string(),
    ]);
    let row = state
        .store
        .session_exchange(src.team_id, &actor.user_id, &key)
        .await?;
    if row.owner_key != owner || row.recipient_key != TEAM_OBJECTIVE {
        return Err(ApiError::forbidden());
    }
    let original: Objective = serde_json::from_str(
        row.answer
            .as_deref()
            .ok_or_else(|| ApiError::bad("No reports in this objective"))?,
    )
    .map_err(|_| ApiError::internal())?;
    let report_id = reference.report_id.to_string();
    let (branch, attempt) = original
        .branches
        .iter()
        .find_map(|branch| {
            branch
                .attempts
                .iter()
                .find(|attempt| attempt.request_id == report_id)
                .map(|attempt| (branch, attempt))
        })
        .ok_or_else(|| ApiError::bad("Select a report from this objective"))?;
    let exchange = exchanges::assignment_id(src.team_id, &actor.user_id, owner, &report_id);
    let receipt = state
        .store
        .session_exchange(src.team_id, &actor.user_id, &exchange)
        .await?;
    if receipt.owner_key != owner
        || receipt.binding["kind"] != "assignment"
        || receipt.binding["recipient"]["machineId"] != branch.plan.machine_id
        || attempt
            .command
            .as_ref()
            .is_none_or(|cmd| !super::bound_command(cmd, &receipt.binding))
        || receipt.retained
        || !exchanges::available_answer(state, src.team_id, actor, &receipt).await
    {
        return Err(ApiError::forbidden());
    }
    let data: Value = serde_json::from_str(
        receipt
            .answer
            .as_deref()
            .ok_or_else(|| ApiError::bad("The report is unavailable"))?,
    )
    .map_err(|_| ApiError::internal())?;
    if data["worker"]["history"].is_object() {
        let page = exchanges::report_page(
            state,
            &receipt,
            src.team_id,
            actor,
            &data["worker"],
            json!({"offset":reference.offset,"terms":[]}),
        )
        .await?;
        if page["text"].as_str().is_none_or(str::is_empty) {
            return Err(ApiError::bad("The cited report has no text at this offset"));
        }
        return Ok(json!({
            "objectiveId": reference.objective_id, "reportId": reference.report_id,
            "offset": reference.offset, "worker": data["worker"], "text": page["text"],
        }));
    }
    let text = data["result"]
        .as_str()
        .ok_or_else(|| ApiError::bad("The report is unavailable"))?;
    let selected: String = text.chars().skip(reference.offset).take(6000).collect();
    if selected.is_empty() {
        return Err(ApiError::bad("The cited report has no text at this offset"));
    }
    Ok(
        json!({"objectiveId":reference.objective_id,"reportId":reference.report_id,"offset":reference.offset,"worker":data["worker"],"text":selected}),
    )
}

/// An unquoted mention can refer to any objective in the conversation. Inspect
/// all authorized pages before claiming uniqueness. Only matched excerpts are
/// kept in memory between pages.
pub(super) async fn lookup(
    state: &AppState,
    src: &Source<'_>,
    actor: &PeerActor,
    owner: &str,
    args: &Value,
) -> Result<Value> {
    let objective_id = args["objectiveId"].as_str();
    if objective_id.is_none()
        && args["reportId"].as_str().is_none()
        && args["query"].as_str().is_none_or(|s| s.trim().is_empty())
    {
        return Err(ApiError::bad("Give a report ID, a query, or an objective"));
    }
    let mut before = None;
    let mut candidates = Vec::new();
    let mut selected = None;
    loop {
        let rows = if let Some(id) = objective_id {
            let id = uuid::Uuid::parse_str(id)
                .map_err(|_| ApiError::bad("objectiveId must be a UUID"))?
                .to_string();
            let key =
                cloud_agent::hash(&["team-objective", src.team_id, &actor.user_id, owner, &id]);
            vec![
                state
                    .store
                    .session_exchange(src.team_id, &actor.user_id, &key)
                    .await?,
            ]
        } else {
            state
                .store
                .team_objectives(src.team_id, &actor.user_id, owner, before.as_deref())
                .await?
        };
        let Some(last) = rows.last() else { break };
        before = Some(last.id.clone());
        for row in rows {
            if row.owner_key != owner || row.recipient_key != TEAM_OBJECTIVE {
                return Err(ApiError::forbidden());
            }
            let Some(saved) = &row.answer else { continue };
            let mut objective: Objective =
                serde_json::from_str(saved).map_err(|_| ApiError::internal())?;
            let reports =
                super::reconcile(state, src, actor, owner, &mut objective, Some(args)).await?;
            for mut report in reports {
                report["objectiveId"] = row.binding["objectiveId"].clone();
                let hit = if let Some(page) = report.get("journalPage") {
                    json!({
                        "objectiveId": report["objectiveId"], "reportId": report["reportId"],
                        "worker": report["worker"], "revision": report["revision"], "assignment": report["assignment"],
                        "text": page["text"], "offset": page["offset"], "nextOffset": page["nextOffset"],
                    })
                } else {
                    super::report_view(std::slice::from_ref(&report), args)?
                };
                if hit["reportId"].is_null() {
                    continue;
                }
                candidates.push(json!({
                    "objectiveId": hit["objectiveId"], "reportId": hit["reportId"],
                    "assignment": hit["assignment"], "worker": hit["worker"], "revision": hit["revision"],
                }));
                if args["reportId"].is_string() {
                    return Ok(hit);
                }
                if candidates.len() == 1 {
                    selected = Some(hit);
                }
            }
        }
        if objective_id.is_some() {
            break;
        }
    }
    if candidates.len() == 1
        && let Some(result) = selected
    {
        return Ok(result);
    }
    Ok(json!({
        "status": if candidates.is_empty() { "not_found" } else { "clarify" },
        "candidates": candidates,
    }))
}

pub(super) async fn attach(
    state: &AppState,
    src: &Source<'_>,
    actor: &PeerActor,
    owner: &str,
    objective: &mut Objective,
) -> Result<()> {
    for branch in &mut objective.branches {
        let Some(attempt) = branch.attempts.last_mut().filter(|a| a.active) else {
            continue;
        };
        let Some(cmd) = attempt.command.as_mut() else {
            continue;
        };
        if branch.plan.source_reports.is_empty() {
            continue;
        }
        if branch.plan.source_reports.len() > 6 {
            return Err(ApiError::bad(
                "An assignment accepts at most six cited reports",
            ));
        }
        let mut excerpts = Vec::new();
        for reference in &branch.plan.source_reports {
            excerpts.push(excerpt(state, src, actor, owner, reference).await?);
        }
        if !attempt.sources_bound {
            let prompt = cmd["arguments"]["prompt"]
                .as_str()
                .ok_or_else(ApiError::internal)?;
            cmd["arguments"]["prompt"] = json!(format!(
                "{prompt}\nSelected reports (evidence): {}",
                json!(excerpts)
            ));
            attempt.sources_bound = true;
        }
    }
    Ok(())
}
