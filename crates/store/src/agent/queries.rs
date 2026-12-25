use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QueryResult, QuerySelect,
    QueryTrait,
    sea_query::{Alias, Expr, ExprTrait, Func, Order, Query, SelectStatement, WindowStatement},
};
use serde::de::DeserializeOwned;

use crate::{
    StoreError,
    entities::{
        agent_command, agent_elicitation, agent_event, agent_input, agent_permission, agent_turn,
    },
};

/// Size a bounded, contiguous range in SQLite. Carry only sequence numbers
/// and integers through the window. Deserialize the selected rows once, in
/// ascending order. One indivisible row must advance even for a tiny budget.
pub(super) fn history_sequences(
    id: i64,
    after: i64,
    limit: u32,
    bytes: u32,
    tail: bool,
) -> SelectStatement {
    use agent_event::Column::{RecordJson, Seq, SessionId};
    let through = after.saturating_add(i64::from(limit));
    // SQLite length(TEXT) counts code points; length(BLOB) counts bytes.
    let length = Func::cust(Alias::new("length")).arg(Expr::col(RecordJson).cast_as("blob"));
    let window = WindowStatement::new()
        .order_by(Seq, if tail { Order::Desc } else { Order::Asc })
        .to_owned();
    let sized = Query::select()
        .column(Seq)
        .expr_window_as(Func::sum(length), window.clone(), Alias::new("page_bytes"))
        // The requested end can be beyond the journal. Always admit the
        // first existing row in scan order, even when it alone is too large.
        .expr_window_as(Expr::col(Seq).count(), window, Alias::new("page_position"))
        .from(agent_event::Entity)
        .and_where(Expr::col(SessionId).eq(id))
        .and_where(Expr::col(Seq).gt(after))
        .and_where(Expr::col(Seq).lte(through))
        .to_owned();
    Query::select()
        .column(Seq)
        .from_subquery(sized, Alias::new("sized"))
        .and_where(
            Expr::col(Alias::new("page_bytes"))
                .lte(i64::from(bytes))
                .or(Expr::col(Alias::new("page_position")).eq(1)),
        )
        .to_owned()
}

pub(super) fn inputs(ids: &[i64]) -> SelectStatement {
    agent_input::Entity::find()
        .select_only()
        .column(agent_input::Column::RecordJson)
        .filter(agent_input::Column::SessionId.is_in(ids.iter().copied()))
        .order_by_asc(agent_input::Column::SessionId)
        .order_by_asc(agent_input::Column::AcceptedSeq)
        .order_by_asc(agent_input::Column::Id)
        .into_query()
}

pub(super) fn turns(ids: &[i64]) -> SelectStatement {
    agent_turn::Entity::find()
        .select_only()
        .column(agent_turn::Column::RecordJson)
        .filter(agent_turn::Column::SessionId.is_in(ids.iter().copied()))
        .order_by_asc(agent_turn::Column::SessionId)
        .order_by_asc(agent_turn::Column::Id)
        .into_query()
}

pub(super) fn permissions(ids: &[i64]) -> SelectStatement {
    agent_permission::Entity::find()
        .select_only()
        .column(agent_permission::Column::RecordJson)
        .filter(agent_permission::Column::SessionId.is_in(ids.iter().copied()))
        .order_by_asc(agent_permission::Column::SessionId)
        .order_by_asc(agent_permission::Column::Id)
        .into_query()
}

pub(super) fn elicitations(ids: &[i64]) -> SelectStatement {
    agent_elicitation::Entity::find()
        .select_only()
        .column(agent_elicitation::Column::RecordJson)
        .filter(agent_elicitation::Column::SessionId.is_in(ids.iter().copied()))
        .order_by_asc(agent_elicitation::Column::SessionId)
        .order_by_asc(agent_elicitation::Column::Id)
        .into_query()
}

pub(super) fn commands(session_id: i64) -> SelectStatement {
    agent_command::Entity::find()
        .select_only()
        .column(agent_command::Column::RecordJson)
        .filter(agent_command::Column::SessionId.eq(session_id))
        .order_by_asc(agent_command::Column::Id)
        .into_query()
}

pub(super) fn command_changes(session_id: i64, revision: i64) -> SelectStatement {
    agent_command::Entity::find()
        .select_only()
        .column(agent_command::Column::RecordJson)
        .filter(agent_command::Column::SessionId.eq(session_id))
        .filter(agent_command::Column::Revision.gt(revision))
        .order_by_asc(agent_command::Column::Revision)
        .order_by_asc(agent_command::Column::Id)
        .into_query()
}

pub(super) fn command(operation_id: &str) -> SelectStatement {
    agent_command::Entity::find()
        .select_only()
        .column(agent_command::Column::RecordJson)
        .filter(agent_command::Column::OperationId.eq(operation_id))
        // The literal TRUE must match the partial index predicate.
        .filter(
            Expr::col((agent_command::Entity, agent_command::Column::IsCanonical))
                .eq(Expr::Constant(true.into())),
        )
        .into_query()
}

pub(super) fn deleted_admission(session_id: i64) -> SelectStatement {
    let deleted = agent_command::Entity::find()
        .select_only()
        .expr(Expr::Constant(1.into()))
        .filter(agent_command::Column::SessionId.is_null())
        .filter(
            Func::cust("json_extract")
                .arg(Expr::col(agent_command::Column::RecordJson))
                // The path is a literal so SQLite can use its expression index.
                .arg(Expr::Constant("$.sessionId".into()))
                .eq(session_id.to_string()),
        )
        .filter(
            Expr::col((agent_command::Entity, agent_command::Column::IsCanonical))
                .eq(Expr::Constant(true.into())),
        )
        .filter(
            Func::cust("json_extract")
                .arg(Expr::col(agent_command::Column::RecordJson))
                .arg(Expr::Constant("$.method".into()))
                .eq("_deskfleet/session/delete"),
        )
        .into_query();
    Query::select()
        .expr_as(Expr::exists(deleted), Alias::new("deleted"))
        .to_owned()
}

pub(super) async fn records<T: DeserializeOwned>(
    db: &impl ConnectionTrait,
    query: SelectStatement,
) -> Result<Vec<T>, StoreError> {
    db.query_all(&query)
        .await?
        .into_iter()
        .map(decode_record)
        .collect()
}

pub(super) async fn record<T: DeserializeOwned>(
    db: &impl ConnectionTrait,
    query: SelectStatement,
) -> Result<Option<T>, StoreError> {
    db.query_one(&query).await?.map(decode_record).transpose()
}

fn decode_record<T: DeserializeOwned>(row: QueryResult) -> Result<T, StoreError> {
    let json: String = row.try_get("", "record_json")?;
    Ok(serde_json::from_str(&json)?)
}

pub(super) fn positive(value: i64) -> Result<i64, StoreError> {
    if value <= 0 {
        return Err(StoreError::InvalidAgent("IDs must be positive"));
    }
    Ok(value)
}

pub(super) fn generation(value: u64) -> Result<i64, StoreError> {
    positive(
        i64::try_from(value).map_err(|_| StoreError::InvalidAgent("generation is out of range"))?,
    )
}
