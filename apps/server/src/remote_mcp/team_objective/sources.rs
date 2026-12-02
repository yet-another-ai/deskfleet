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
