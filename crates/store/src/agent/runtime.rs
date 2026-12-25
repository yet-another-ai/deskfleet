use deskfleet_model::{
    AgentElicitationId, AgentInputId, AgentPermissionId, AgentSessionId, AgentTurnId, agent::*,
};
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, TransactionTrait,
    sea_query::{Alias, Expr, ExprTrait, Func, Order, Query, SelectStatement, UnionType},
};
use serde::{Deserialize, Serialize};

use super::{queries, scoped_session};
use crate::{
    LocalCatalog, StoreError,
    entities::{
        agent_elicitation as forms, agent_input as inputs, agent_permission as permissions,
        agent_run as runs, agent_turn as turns,
    },
};

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentRuntimeQuery {
    pub input_id: Option<AgentInputId>,
    pub permission_id: Option<AgentPermissionId>,
    pub elicitation_id: Option<AgentElicitationId>,
    pub turn_id: Option<AgentTurnId>,
    pub generation: Option<u64>,
    pub include_latest_turn: bool,
    pub include_steering: bool,
    pub include_counts: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRuntimeState {
    #[serde(flatten)]
    pub snapshot: AgentSnapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumed_turn_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provisioning_has_input: Option<bool>,
}

pub(super) fn active_turns() -> Expr {
    Expr::col(turns::Column::State)
        .is_in(["starting", "running", "cancelling"].map(|state| Expr::Constant(state.into())))
}

pub(super) fn latest_run(id: i64) -> SelectStatement {
    Query::select()
        .column(runs::Column::RecordJson)
        .from(runs::Entity)
        .and_where(runs::Column::SessionId.eq(id))
        .order_by(runs::Column::Generation, Order::Desc)
        .limit(1)
        .to_owned()
}

// Select IDs through independent indexes before loading their records. An
// OR between state and ID makes SQLite visit every past row for the Session.
fn selected_ids<E: EntityTrait>(
    table: E,
    (owner, key): (E::Column, E::Column),
    id: i64,
    predicate: Expr,
    requested: Option<i64>,
) -> SelectStatement {
    let mut selected = Query::select();
    selected
        .column(key)
        .from(table)
        .and_where(owner.eq(id))
        .and_where(predicate);
    if let Some(requested) = requested {
        selected.union(
            UnionType::All,
            Query::select()
                .column(key)
                .from(table)
                .and_where(owner.eq(id))
                .and_where(key.eq(requested))
                .to_owned(),
        );
    }
    selected
}

pub(super) fn selected_turns(id: i64, options: &AgentRuntimeQuery) -> SelectStatement {
    use turns::Column::{Id, RecordJson, SessionId};
    let mut selected = selected_ids(
        turns::Entity,
        (SessionId, Id),
        id,
        active_turns(),
        options.turn_id.map(|key| key.as_i64()),
    );
    if options.include_latest_turn {
        let latest = Query::select()
            .column(Id)
            .from(turns::Entity)
            .and_where(SessionId.eq(id))
            .order_by(Id, Order::Desc)
            .limit(1)
            .to_owned();
        selected.union(UnionType::All, Query::select().expr(latest).to_owned());
    }
    Query::select()
        .column(RecordJson)
        .from(turns::Entity)
        .and_where(Id.in_subquery(selected))
        .order_by(Id, Order::Asc)
        .to_owned()
}

pub(super) fn selected_inputs(
    id: i64,
    options: &AgentRuntimeQuery,
    turns: &[AgentTurn],
) -> SelectStatement {
    use inputs::Column::{AcceptedSeq, Id, RecordJson, SessionId, State};
    let first = Query::select()
        .column(Id)
        .from(inputs::Entity)
        .and_where(SessionId.eq(id))
        .and_where(Expr::col(State).eq(Expr::Constant("pending".into())))
        .order_by(AcceptedSeq, Order::Asc)
        .order_by(Id, Order::Asc)
        .limit(1)
        .to_owned();
    let mut selected = selected_ids(
        inputs::Entity,
        (SessionId, Id),
        id,
        Expr::col(State).eq(Expr::Constant("dispatching".into())),
        options.input_id.map(|key| key.as_i64()),
    );
    selected.union(UnionType::All, Query::select().expr(first).to_owned());
    if options.include_steering {
        for turn in turns.iter().filter(|turn| {
            matches!(
                turn.state,
                TurnState::Starting | TurnState::Running | TurnState::Cancelling
            )
        }) {
            // A partial unique index permits at most one active turn per Session.
            let field = |path: &'static str| {
                Func::cust("json_extract")
                    .arg(Expr::col(RecordJson))
                    .arg(Expr::Constant(path.into()))
            };
            let steer = Query::select()
                .column(Id)
                .from(inputs::Entity)
                .and_where(SessionId.eq(id))
                .and_where(field("$.turnId").is_not_null())
                .and_where(field("$.actualDelivery").eq(Expr::Constant("steer".into())))
                .and_where(field("$.turnId").eq(turn.id.as_i64().to_string()))
                .limit(1)
                .to_owned();
            selected.union(UnionType::All, Query::select().expr(steer).to_owned());
        }
    }
    Query::select()
        .column(RecordJson)
        .from(inputs::Entity)
        .and_where(Id.in_subquery(selected))
        .order_by(AcceptedSeq, Order::Asc)
        .order_by(Id, Order::Asc)
        .to_owned()
}

fn pending<E: EntityTrait>(
    table: E,
    (owner, key, state, record): (E::Column, E::Column, E::Column, E::Column),
    id: i64,
    requested: Option<i64>,
) -> SelectStatement {
    let selected = selected_ids(
        table,
        (owner, key),
        id,
        Expr::col(state).eq(Expr::Constant("pending".into())),
        requested,
    );
    Query::select()
        .column(record)
        .from(table)
        .and_where(key.in_subquery(selected))
        .order_by(key, Order::Asc)
        .to_owned()
}

pub(super) fn counts(id: i64) -> SelectStatement {
    let mut count = Query::select();
    count
        .expr(Expr::col(turns::Column::SessionId).count())
        .from(turns::Entity)
        .and_where(turns::Column::SessionId.eq(id));
    let mut consumed = count.clone();
    consumed.and_where(
        Func::cust("json_extract")
            .arg(Expr::col(turns::Column::RecordJson))
            .arg(Expr::Constant("$.consumed".into()))
            .eq(Expr::Constant(1.into())),
    );
    Query::select()
        .expr_as(count, Alias::new("total"))
        .expr_as(consumed, Alias::new("consumed"))
        .to_owned()
}

impl LocalCatalog {
    /// A consistent working set, not a replacement for an authoritative snapshot.
    /// Include a requested row even if it was already resolved by another viewer.
    pub async fn agent_runtime(
        &self,
        session_id: AgentSessionId,
        options: AgentRuntimeQuery,
    ) -> Result<Option<AgentRuntimeState>, StoreError> {
        let db = self.catalog.database().begin().await?;
        let Some(session) = scoped_session(&db, self.machine.id.as_i64(), session_id).await? else {
            db.commit().await?;
            return Ok(None);
        };
        let id = session_id.as_i64();
        let mut run = latest_run(id);
        if let Some(generation) = options.generation {
            run.and_where(runs::Column::Generation.eq(queries::generation(generation)?));
        }
        let runs = queries::records(&db, run).await?;
        let turns = queries::records(&db, selected_turns(id, &options)).await?;
        let inputs = queries::records(&db, selected_inputs(id, &options, &turns)).await?;
        // A second submission can resume provisioning even if the first
        // input was already withdrawn and is absent from the working set.
        let provisioning_has_input = if session.lifecycle == SessionLifecycle::Provisioning {
            Some(
                !inputs.is_empty()
                    || db
                        .query_one(
                            Query::select()
                                .column(inputs::Column::Id)
                                .from(inputs::Entity)
                                .and_where(inputs::Column::SessionId.eq(id))
                                .limit(1),
                        )
                        .await?
                        .is_some(),
            )
        } else {
            None
        };
        use forms::Column as F;
        use permissions::Column as P;
        let permissions = queries::records(
            &db,
            pending(
                permissions::Entity,
                (P::SessionId, P::Id, P::State, P::RecordJson),
                id,
                options.permission_id.map(|key| key.as_i64()),
            ),
        )
        .await?;
        let elicitations = queries::records(
            &db,
            pending(
                forms::Entity,
                (F::SessionId, F::Id, F::State, F::RecordJson),
                id,
                options.elicitation_id.map(|key| key.as_i64()),
            ),
        )
        .await?;
        let (turn_count, consumed_turn_count) = if options.include_counts {
            let row = db
                .query_one(&counts(id))
                .await?
                .ok_or(StoreError::InvalidAgent("missing turn counts"))?;
            (
                Some(row.try_get("", "total")?),
                Some(row.try_get("", "consumed")?),
            )
        } else {
            (None, None)
        };
        db.commit().await?;
        Ok(Some(AgentRuntimeState {
            snapshot: AgentSnapshot {
                session,
                runs,
                inputs,
                turns,
                permissions,
                elicitations,
            },
            turn_count,
            consumed_turn_count,
            provisioning_has_input,
        }))
    }
}
