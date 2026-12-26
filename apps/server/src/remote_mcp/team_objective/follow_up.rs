//! A delivered implementation can release its existing independent reviewer
//! without a model turn. No text from the callback selects the command.
use super::{ApiError, AppState, Objective, Result, Source, cloud_agent, model::Role};
use actix_web::web;
use deskfleet_control_store::session_exchanges::SessionExchange;
use serde_json::json;

pub(in crate::remote_mcp) async fn start_review(
    state: &web::Data<AppState>,
    team: &str,
    exchange: &SessionExchange,
    session: &str,
    login_id: &str,
    request: &str,
    objective_key: &str,
) -> Result<()> {
    let row = state
        .store
        .session_exchange(team, &exchange.user_id, objective_key)
        .await?;
    if row.owner_key != exchange.owner_key || row.recipient_key != super::TEAM_OBJECTIVE {
        return Err(ApiError::forbidden());
    }
    let Some(text) = row.answer else {
        return Ok(());
    };
    let goal: Objective = serde_json::from_str(&text).map_err(|_| ApiError::internal())?;
    if goal.status() != "working" {
        return Ok(());
    }
    let Some(implementation) = goal.branches.iter().find(|b| {
        !b.stopped
            && b.plan.role == Role::Implement
            && b.current().is_some_and(|a| a.request_id == request)
    }) else {
        return Ok(());
    };
    let reviewers: Vec<_> = goal
        .branches
        .iter()
        .filter(|b| {
            !b.stopped
                && b.plan.role == Role::Verify
                && b.plan.required
                && b.plan.depends_on.contains(&implementation.plan.key)
        })
        .map(|b| &b.plan.key)
        .collect();
    if reviewers.is_empty() {
        return Ok(());
    }
    let login = cloud_agent::authorize_worker_conversation(
        state,
        team,
        session,
        cloud_agent::WorkerPrincipal {
            user_id: &exchange.user_id,
            login_id,
        },
    )
    .await?;
    let actor = crate::api::actor(&login);
    let src = Source {
        login_id: Some(&login.id),
        team_id: team,
        session_id: session,
        machine_id: None,
        super_agent: true,
    };
    let id = &row.binding["objectiveId"];
    let plan = super::handle(
        state,
        &src,
        &actor,
        &json!({"action":"advance","objectiveId":id}),
    )
    .await?;
    if plan["revision"] != goal.revision || plan["status"] != "working" {
        return Ok(());
    }
    // Only the verified dependency may release a review. A concurrent
    // retry, rejection or re-plan can replace it without changing the title.
    let current = plan["assignments"].as_array().is_some_and(|assignments| {
        assignments.iter().any(|a| {
            a["key"] == implementation.plan.key
                && a["reports"].as_array().is_some_and(|reports| {
                    reports
                        .iter()
                        .any(|r| r["current"] == true && r["reportId"] == request)
                })
        })
    });
    if !current {
        return Ok(());
    }
    for command in plan["commands"].as_array().into_iter().flatten() {
        if reviewers.iter().any(|key| command["assignment"] == **key) {
            super::handle(
                state,
                &src,
                &actor,
                &json!({"action":"dispatch","objectiveId":id,
                        "requestId":command["arguments"]["requestId"]}),
            )
            .await?;
        }
    }
    Ok(())
}
