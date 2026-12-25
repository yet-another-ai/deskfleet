use deskfleet_model::{
    AgentSessionId,
    agent::{AgentInput, AgentSessionRecord, AgentSnapshot, AgentTurn},
};
use sea_orm::{
    ColumnTrait, ConnectionTrait, TransactionTrait,
    sea_query::{Alias, Expr, ExprTrait, Func, JoinType, Order, Query, SelectStatement, UnionType},
};
use std::collections::{BTreeMap, BTreeSet};

use super::{queries, scoped_session, scoped_sessions, snapshots::QUERY_PAGE};
use crate::{
    LocalCatalog, StoreError,
    entities::{
        agent_command as command, agent_elicitation as question, agent_input as input,
        agent_session as session, agent_turn as turn,
    },
};

impl LocalCatalog {
    pub async fn agent_system_backlogs(&self) -> Result<Vec<AgentSessionRecord>, StoreError> {
        queries::records(
            self.catalog.database(),
            system_backlogs(self.machine.id.as_i64()),
        )
        .await
    }

    /// A remote creation receipt can arrive after the worker finishes. Only a
    /// completed delivery receipt can remove the corresponding candidate.
    pub async fn agent_result_candidates(&self) -> Result<Vec<AgentSessionId>, StoreError> {
        self.catalog
            .database()
            .query_all(&result_candidates(self.machine.id.as_i64(), None))
            .await?
            .iter()
            .map(|row| Ok(AgentSessionId::from(row.try_get::<i64>("", "session_id")?)))
            .collect()
    }

    /// Recheck the outbox and capture ownership evidence at one watermark.
    /// Include every participant, including local users and in-flight steers.
    /// Only the conversation journal supplies assistant output.
    pub async fn agent_result_evidence(
        &self,
        id: AgentSessionId,
    ) -> Result<Option<AgentSnapshot>, StoreError> {
        let machine = self.machine.id.as_i64();
        let db = self.catalog.database().begin().await?;
        let mut query = result_candidates(machine, Some(id));
        query
            .clear_selects()
            .expr_as(
                Expr::col((turn::Entity, turn::Column::Id)),
                Alias::new("turn_id"),
            )
            .expr_as(
                Expr::col((input::Entity, input::Column::Id)),
                Alias::new("input_id"),
            )
            .expr_as(
                input_field(CONTINUE).cast_as("text"),
                Alias::new("origin_id"),
            );
        let rows = db.query_all(&query).await?;
        if rows.is_empty() {
            db.commit().await?;
            return Ok(None);
        }
        let Some(session) = scoped_session(&db, machine, id).await? else {
            db.commit().await?;
            return Ok(None);
        };
        let id = id.as_i64();
        let mut inputs = BTreeMap::new();
        let mut turns = BTreeMap::new();
        for page in rows.chunks(QUERY_PAGE) {
            let mut owners = BTreeSet::new();
            let mut ids = BTreeSet::new();
            for row in page {
                ids.insert(row.try_get::<i64>("", "turn_id")?);
                owners.insert(row.try_get::<i64>("", "input_id")?);
                if let Some(original) = row
                    .try_get::<Option<String>>("", "origin_id")?
                    .and_then(|value| value.parse::<i64>().ok())
                {
                    owners.insert(original);
                }
            }
            let target = queries::turns(&[id])
                .and_where(turn::Column::Id.is_in(ids.iter().copied()))
                .to_owned();
            for turn in queries::records::<AgentTurn>(&db, target).await? {
                owners.insert(turn.initial_input_id.as_i64());
                turns.insert(turn.id, turn);
            }
            for input in
                queries::records::<AgentInput>(&db, evidence_inputs(id, &ids, &owners)).await?
            {
                inputs.insert((input.accepted_seq, input.id), input);
            }
        }
        let waiting = queries::elicitations(&[id])
            .and_where(question::Column::State.eq("pending"))
            .to_owned();
        let elicitations = queries::records(&db, waiting).await?;
        db.commit().await?;
        Ok(Some(AgentSnapshot {
            session,
            runs: Vec::new(),
            permissions: Vec::new(),
            elicitations,
            inputs: inputs.into_values().collect(),
            turns: turns.into_values().collect(),
        }))
    }
}

const CONTINUE: &str = r#"$.content[0]._meta."deskfleet/sessionExchange".continueInputId"#;

fn assignment() -> Expr {
    input_field("$.author.via")
        .is_in(["mcp", "super_agent_mcp"])
        .and(
            input_field(r#"$.content[0]._meta."deskfleet/delegation".requestId"#)
                .is_not_null()
                .or(input_field(CONTINUE).is_not_null()),
        )
}

/// Preserve routing markers and authors, never the prompt or attachments.
pub(super) fn evidence_inputs(
    id: i64,
    turns: &BTreeSet<i64>,
    owners: &BTreeSet<i64>,
) -> SelectStatement {
    use input::Column::{Id, RecordJson, SessionId, State};
    let select_ids = |filter| {
        Query::select()
            .column(Id)
            .from(input::Entity)
            .and_where(SessionId.eq(id))
            .and_where(filter)
            .to_owned()
    };
    let mut ids = select_ids(Id.is_in(owners.iter().copied()));
    ids.union(
        UnionType::All,
        select_ids(
            input_field("$.turnId")
                .is_not_null()
                .and(input_field("$.turnId").is_in(turns.iter().map(i64::to_string))),
        ),
    )
    .union(
        UnionType::All,
        select_ids(Expr::col(State).eq(Expr::Constant("dispatching".into()))),
    )
    // A valid later answer supersedes an earlier result even before dispatch.
    .union(
        UnionType::All,
        select_ids(
            assignment().and(input_field(CONTINUE).is_in(owners.iter().map(i64::to_string))),
        ),
    );
    let markers = Func::cust("json_object")
        .arg("deskfleet/delegation")
        .arg(input_field(r#"$.content[0]._meta."deskfleet/delegation""#))
        .arg("deskfleet/sessionExchange")
        .arg(input_field(
            r#"$.content[0]._meta."deskfleet/sessionExchange""#,
        ));
    let content = Func::cust("json_array").arg(
        Func::cust("json_object")
            .arg("type")
            .arg("text")
            .arg("text")
            .arg("")
            .arg("_meta")
            .arg(markers),
    );
    let projected = Func::cust("json_set")
        .arg(Expr::col(RecordJson))
        .arg("$.content")
        .arg(content);
    Query::select()
        .expr_as(projected, RecordJson)
        .from(input::Entity)
        .and_where(Id.in_subquery(ids))
        .to_owned()
}

pub(super) fn system_backlogs(machine: i64) -> SelectStatement {
    let pending = Query::select()
        .column(input::Column::SessionId)
        .from(input::Entity)
        .and_where(Expr::col(input::Column::State).eq(Expr::Constant("pending".into())))
        .and_where(input_field("$.author.kind").eq("system"))
        .and_where(Func::coalesce([input_field("$.error"), Expr::val("")]).eq(""))
        .to_owned();
    let id = (session::Entity, session::Column::SessionId);
    scoped_sessions(machine, session::Column::RecordJson)
        .and_where(Expr::col(id).in_subquery(pending))
        .and_where(Expr::col(session::Column::Lifecycle).eq("ready"))
        .and_where(Expr::col(session::Column::ArchiveState).eq("active"))
        .order_by(id, Order::Asc)
        .to_owned()
}

// Use literal JSON paths and states to match SQLite's partial expression indexes.
fn input_field(path: &'static str) -> Expr {
    Func::cust("json_extract")
        .arg(Expr::col((input::Entity, input::Column::RecordJson)))
        .arg(Expr::Constant(path.into()))
        .into()
}

fn delivered(form: bool) -> Expr {
    // printf yields the wire ID as text without CAST's column affinity,
    // allowing a seek on every key in the SQLite expression index.
    let field = |path: &'static str| {
        Func::cust("json_extract")
            .arg(Expr::col((command::Entity, command::Column::RecordJson)))
            .arg(Expr::Constant(path.into()))
    };
    let prompt = field("$.params.elicitationId");
    Expr::exists(
        Query::select()
            .expr(Expr::Constant(1.into()))
            .from(command::Entity)
            .and_where(Expr::col(command::Column::IsCanonical).eq(Expr::Constant(true.into())))
            .and_where(Expr::col(command::Column::State).eq(Expr::Constant("completed".into())))
            .and_where(field("$.method").eq(Expr::Constant("_deskfleet/mcp/result".into())))
            .and_where(
                Expr::col((command::Entity, command::Column::SessionId))
                    .equals((input::Entity, input::Column::SessionId)),
            )
            .and_where(
                field("$.params.inputId").eq(Func::cust("printf")
                    .arg("%lld")
                    .arg(Expr::col((input::Entity, input::Column::Id)))),
            )
            .and_where(field("$.params.turnId").eq(input_field("$.turnId")))
            .and_where(if form {
                prompt.eq(Func::cust("printf")
                    .arg("%lld")
                    .arg(Expr::col((question::Entity, question::Column::Id))))
            } else {
                prompt.is_null()
            })
            .to_owned(),
    )
}

pub(super) fn result_candidates(machine: i64, id: Option<AgentSessionId>) -> SelectStatement {
    let session_id = (input::Entity, input::Column::SessionId);
    let turn_id = (turn::Entity, turn::Column::Id);
    let waiting = Query::select()
        .expr(Expr::Constant(1.into()))
        .from(question::Entity)
        .and_where(Expr::col((question::Entity, question::Column::SessionId)).equals(session_id))
        .and_where(Expr::col((question::Entity, question::Column::TurnId)).equals(turn_id))
        .and_where(Expr::col(question::Column::State).eq(Expr::Constant("pending".into())))
        .and_where(delivered(true).not())
        .to_owned();
    let terminal = Expr::col((turn::Entity, turn::Column::State))
        .is_in(["completed", "interrupted", "cancelled", "failed"])
        .and(delivered(false).not());
    let question = Expr::col((turn::Entity, turn::Column::State))
        .is_in(["starting", "running"])
        .and(
            Expr::col((turn::Entity, turn::Column::InitialInputId))
                .equals((input::Entity, input::Column::Id)),
        )
        .and(Expr::exists(waiting));
    let mut query = Query::select();
    query
        .distinct()
        .column(session_id)
        .from(input::Entity)
        .join(
            JoinType::InnerJoin,
            turn::Entity,
            Expr::col((turn::Entity, turn::Column::SessionId))
                .equals(session_id)
                .and(Expr::col(turn_id).eq(input_field("$.turnId"))),
        )
        .and_where(assignment())
        .and_where(
            Expr::col(session_id).in_subquery(scoped_sessions(machine, session::Column::SessionId)),
        )
        .and_where(terminal.or(question));
    if let Some(id) = id {
        query.and_where(Expr::col(session_id).eq(id.as_i64()));
    }
    query
}
