use deskfleet_model::AgentSessionId;
use sea_orm::{
    ConnectionTrait,
    sea_query::{Alias, DynIden, Expr, ExprTrait, IntoIden, Order, Query, SelectStatement},
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

use super::{runtime::active_turns, scoped_sessions, snapshots::QUERY_PAGE};
use crate::{
    LocalCatalog, StoreError,
    entities::{
        agent_elicitation as forms, agent_input as inputs, agent_permission as permissions,
        agent_run as runs, agent_session as sessions, agent_turn as turns,
    },
};

/// Correlated index seeks avoid joining and multiplying the pending queues.
/// Return counts and identifiers only; no JSON record crosses this query.
pub(super) fn telemetry(machine: i64, ids: &[AgentSessionId]) -> SelectStatement {
    let owner = (sessions::Entity, sessions::Column::SessionId);
    let run = Query::select()
        .column(runs::Column::State)
        .from(runs::Entity)
        .and_where(Expr::col(runs::Column::SessionId).equals(owner))
        .order_by(runs::Column::Generation, Order::Desc)
        .limit(1)
        .to_owned();
    let turn = Query::select()
        .column(turns::Column::Id)
        .from(turns::Entity)
        .and_where(Expr::col(turns::Column::SessionId).equals(owner))
        .and_where(active_turns())
        .limit(1)
        .to_owned();
    let count = |table: DynIden, session: DynIden, state: DynIden, value: &'static str| {
        Query::select()
            .expr(Expr::col(session.clone()).count())
            .from(table)
            .and_where(Expr::col(session).equals(owner))
            .and_where(Expr::col(state).eq(Expr::Constant(value.into())))
            .to_owned()
    };
    let input_count = |value| {
        count(
            inputs::Entity.into_iden(),
            inputs::Column::SessionId.into_iden(),
            inputs::Column::State.into_iden(),
            value,
        )
    };
    let pending = Expr::from(input_count("pending")).add(Expr::from(input_count("dispatching")));
    let approvals = count(
        permissions::Entity.into_iden(),
        permissions::Column::SessionId.into_iden(),
        permissions::Column::State.into_iden(),
        "pending",
    );
    let forms = count(
        forms::Entity.into_iden(),
        forms::Column::SessionId.into_iden(),
        forms::Column::State.into_iden(),
        "pending",
    );
    scoped_sessions(machine, sessions::Column::SessionId)
        .and_where(Expr::col(owner).is_in(ids.iter().map(|id| id.as_i64())))
        .and_where(Expr::col(sessions::Column::ArchiveState).ne("archived"))
        .and_where(Expr::col(sessions::Column::Lifecycle).ne("deleting"))
        .expr_as(run, Alias::new("run"))
        .expr_as(turn, Alias::new("turn"))
        .expr_as(pending, Alias::new("inputs"))
        .expr_as(approvals, Alias::new("permissions"))
        .expr_as(forms, Alias::new("forms"))
        .to_owned()
}

impl LocalCatalog {
    pub async fn agent_telemetry(
        &self,
        ids: &[AgentSessionId],
    ) -> Result<BTreeMap<AgentSessionId, Value>, StoreError> {
        let mut result = BTreeMap::new();
        for page in ids.chunks(QUERY_PAGE) {
            let query = telemetry(self.machine.id.as_i64(), page);
            for row in self.catalog.database().query_all(&query).await? {
                let id: i64 = row.try_get("", "session_id")?;
                let run: Option<String> = row.try_get("", "run")?;
                let turn: Option<i64> = row.try_get("", "turn")?;
                let inputs: i64 = row.try_get("", "inputs")?;
                let permissions: i64 = row.try_get("", "permissions")?;
                let forms: i64 = row.try_get("", "forms")?;
                let mut summary = json!({
                    "runState": run.as_deref().unwrap_or(if turn.is_some() { "running" } else { "idle" }),
                    "busy": turn.is_some() || inputs + permissions + forms > 0,
                    "pendingInputCount": inputs,
                    "pendingPermissionCount": permissions,
                    "pendingElicitationCount": forms,
                });
                if let Some(turn) = turn {
                    summary["activeTurnId"] = turn.to_string().into();
                }
                result.insert(AgentSessionId::from(id), summary);
            }
        }
        Ok(result)
    }
}
