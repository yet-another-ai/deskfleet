use deskfleet_model::{AgentSessionId, agent::*};
use sea_orm::{
    ColumnTrait, TransactionTrait,
    sea_query::{Alias, Expr, ExprTrait, Order, Query, SelectStatement},
};
use serde::Serialize;
use serde_json::Value;

use super::{queries, runtime::latest_run, scoped_session};
use crate::{LocalCatalog, StoreError, entities::agent_input};

#[derive(Serialize)]
pub struct ViewerSnapshot {
    pub session: AgentSessionRecord,
    pub compact: bool,
    pub runs: Vec<AgentRun>,
    pub inputs: Vec<Value>,
    pub turns: Vec<AgentTurn>,
    pub permissions: Vec<AgentPermission>,
    pub elicitations: Vec<AgentElicitation>,
}

fn viewer_inputs(id: i64) -> SelectStatement {
    use agent_input::Column::{AcceptedSeq, Id, RecordJson, SessionId, State};
    let mut recent = Query::select();
    recent
        .column(Id)
        .from(agent_input::Entity)
        .and_where(SessionId.eq(id))
        .order_by(AcceptedSeq, Order::Desc)
        .order_by(Id, Order::Desc);
    let latest = recent
        .clone()
        .and_where(State.ne("withdrawn"))
        .limit(1)
        .to_owned();
    let keep_body = Expr::col(Id)
        .in_subquery(recent.limit(4).to_owned())
        .or(Expr::col(Id).in_subquery(latest));
    // SeaQuery cannot model SQLite's table-valued json_each. The expression
    // receives just this record and whether it is eligible for recent context.
    let projected = Expr::cust_with_exprs(
        include_str!("viewer_input.sql"),
        [Expr::col(RecordJson), keep_body],
    );
    Query::select()
        .expr_as(projected, Alias::new("record_json"))
        .from(agent_input::Entity)
        .and_where(SessionId.eq(id))
        .order_by(AcceptedSeq, Order::Asc)
        .order_by(Id, Order::Asc)
        .to_owned()
}

impl LocalCatalog {
    /// Preserve every turn boundary and actionable request while leaving old
    /// bodies in the journal. Never serialize a full snapshot on this path.
    pub async fn agent_viewer_snapshot(
        &self,
        session_id: AgentSessionId,
    ) -> Result<Option<ViewerSnapshot>, StoreError> {
        let db = self.catalog.database().begin().await?;
        let Some(session) = scoped_session(&db, self.machine.id.as_i64(), session_id).await? else {
            db.commit().await?;
            return Ok(None);
        };
        let id = session_id.as_i64();
        let snapshot = ViewerSnapshot {
            session,
            compact: true,
            runs: queries::records(&db, latest_run(id)).await?,
            inputs: queries::records(&db, viewer_inputs(id)).await?,
            turns: queries::records(&db, queries::turns(&[id])).await?,
            permissions: queries::records(&db, queries::permissions(&[id])).await?,
            elicitations: queries::records(&db, queries::elicitations(&[id])).await?,
        };
        db.commit().await?;
        Ok(Some(snapshot))
    }
}
