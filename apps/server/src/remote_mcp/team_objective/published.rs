use super::{AppState, PeerActor, Result, exchanges, model::Objective};
use crate::error::ApiError;
use deskfleet_control_store::Error as StoreError;
use serde_json::{Value, json};

mod work;
pub(crate) use work::published_work;
pub(super) use work::reported;

/// Acceptance is the publication. The normal conversation can reconstruct the
/// user's conclusion from its durable owner state on any device.
pub(crate) async fn published_conclusions(
    state: &AppState,
    team: &str,
    actor: &PeerActor,
    registration: Option<&str>,
    session: &str,
) -> Result<Vec<Value>> {
    let owner = exchanges::conversation_key(registration, session);
    let mut cursor = None;
    let mut published = Vec::new();
    loop {
        let rows = state
            .store
            .team_objectives(team, &actor.user_id, &owner, cursor.as_deref())
            .await?;
        let Some(last) = rows.last() else { break };
        cursor = Some(last.id.clone());
        for row in rows {
            let Some(saved) = &row.answer else { continue };
            let objective: Objective =
                serde_json::from_str(saved).map_err(|_| ApiError::internal())?;
            let Some(conclusion) = &objective.conclusion else {
                continue;
            };
            let mut evidence = Vec::new();
            for branch in &objective.branches {
                let Some(attempt) = branch.current() else {
                    continue;
                };
                let Some(report) = &attempt.evidence else {
                    continue;
                };
                let key =
                    exchanges::assignment_id(team, &actor.user_id, &owner, &attempt.request_id);
                let receipt = match state
                    .store
                    .session_exchange(team, &actor.user_id, &key)
                    .await
                {
                    Ok(saved) => saved,
                    Err(StoreError::NotFound) => continue,
                    Err(error) => return Err(error.into()),
                };
                if receipt.owner_key != owner {
                    continue;
                }
                match exchanges::available_answer(state, team, actor, &receipt).await {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(error) if exchanges::is_transient_worker_error(&error) => continue,
                    Err(error) => return Err(error),
                }
                evidence.push(json!({
                    "assignment": branch.plan.key, "role": branch.plan.role,
                    "machineId": report.worker["machineId"], "sessionId": report.worker["sessionId"],
                    "turnId": report.worker["turnId"], "reportId": attempt.request_id,
                    "artifact": report.artifact, "references": report.references,
                }));
            }
            let accepted_at = objective.accepted_at.unwrap_or(row.updated_at);
            published.push((
                accepted_at,
                row.id,
                json!({
                    "objectiveId": row.binding["objectiveId"], "revision": objective.revision,
                    "conclusion": conclusion, "acceptedAt": accepted_at, "evidence": evidence,
                }),
            ));
        }
    }
    published.sort_unstable_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    Ok(published.into_iter().map(|(_, _, result)| result).collect())
}
