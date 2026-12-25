//! Recover prompt decisions and provider configuration without loading a conversation.
use deskfleet_model::{AgentSequence, AgentSessionId, agent::AgentEvent};
use sea_orm::{
    ConnectionTrait, TransactionTrait,
    sea_query::{Condition, Expr, ExprTrait, Func, JoinType, Order, Query, SelectStatement},
};

use super::{queries::records, scoped_sessions};
use crate::{
    LocalCatalog, StoreError,
    entities::{
        agent_event as events, agent_input as inputs, agent_session as sessions,
        agent_turn as turns,
    },
};

fn initial_inputs(machine: i64, id: AgentSessionId, join: JoinType) -> SelectStatement {
    let mut initial = Query::select();
    initial
        .from(inputs::Entity)
        .join(join, turns::Entity, Expr::Constant(true.into()))
        .and_where(
            Expr::col((turns::Entity, turns::Column::InitialInputId))
                .equals((inputs::Entity, inputs::Column::Id)),
        )
        .and_where(Expr::col((inputs::Entity, inputs::Column::SessionId)).eq(id.as_i64()))
        .and_where(Expr::col((turns::Entity, turns::Column::SessionId)).eq(id.as_i64()))
        .and_where(
            Expr::col((inputs::Entity, inputs::Column::SessionId))
                .in_subquery(scoped_sessions(machine, sessions::Column::SessionId)),
        )
        .limit(1);
    initial
}

pub(super) fn reply_style(machine: i64, id: AgentSessionId) -> SelectStatement {
    // CROSS JOIN keeps SQLite on the sparse style index first. Otherwise
    // ORDER BY can scan every turn backwards and fetch every initial input.
    initial_inputs(machine, id, JoinType::CrossJoin)
        .column((inputs::Entity, inputs::Column::ReplyStyle))
        .and_where(Expr::col((inputs::Entity, inputs::Column::ReplyStyle)).is_not_null())
        .and_where(
            Expr::col((inputs::Entity, inputs::Column::State)).is_in(["delivered", "dispatching"]),
        )
        .order_by((turns::Entity, turns::Column::Id), Order::Desc)
        .to_owned()
}

impl LocalCatalog {
    /// The latest explicit reply preference follows actual turn order. Only
    /// a consumed ordinary task retires the first-task branch instructions.
    pub async fn agent_prompt_context(
        &self,
        id: AgentSessionId,
    ) -> Result<(bool, bool), StoreError> {
        let db = self.catalog.database().begin().await?;
        let style = db
            .query_one(&reply_style(self.machine.id.as_i64(), id))
            .await?
            .map(|row| row.try_get::<bool>("", "reply_style"))
            .transpose()?
            .unwrap_or(false);
        let task = db
            .query_one(
                initial_inputs(self.machine.id.as_i64(), id, JoinType::InnerJoin)
                    .column((turns::Entity, turns::Column::Id))
                    .and_where(
                        Expr::col((inputs::Entity, inputs::Column::OrdinaryTask))
                            .eq(Expr::Constant(true.into())),
                    )
                    .and_where(
                        Func::cust("json_extract")
                            .arg(Expr::col((turns::Entity, turns::Column::RecordJson)))
                            .arg(Expr::Constant("$.consumed".into()))
                            .eq(Expr::Constant(1.into())),
                    ),
            )
            .await?
            .is_some();
        db.commit().await?;
        Ok((style, task))
    }

    pub async fn agent_configuration_events(
        &self,
        id: AgentSessionId,
        through: AgentSequence,
    ) -> Result<Vec<AgentEvent>, StoreError> {
        // SQLite partial indexes require identical literal JSON paths and
        // values. Keep these constant predicates in sync with the migration.
        let field = |path: &'static str| {
            Func::cust("json_extract")
                .arg(Expr::col(events::Column::RecordJson))
                .arg(Expr::Constant(path.into()))
        };
        let query = Query::select()
            .column(events::Column::RecordJson)
            .from(events::Entity)
            .and_where(Expr::col(events::Column::SessionId).eq(id.as_i64()))
            .and_where(
                Expr::col(events::Column::SessionId).in_subquery(scoped_sessions(
                    self.machine.id.as_i64(),
                    sessions::Column::SessionId,
                )),
            )
            .and_where(Expr::col(events::Column::Seq).lte(through.as_i64()))
            .cond_where(
                Condition::any()
                    .add(field("$.payload.update.sessionUpdate").is_in([
                        Expr::Constant("available_commands_update".into()),
                        Expr::Constant("config_option_update".into()),
                    ]))
                    .add(
                        field("$.payload.method")
                            .eq(Expr::Constant("_deskfleet/session/create".into())),
                    )
                    .add(field("$.payload.state").eq(Expr::Constant("starting".into()))),
            )
            .order_by(events::Column::Seq, Order::Desc)
            .limit(32)
            .to_owned();
        records(self.catalog.database(), query).await
    }
}
