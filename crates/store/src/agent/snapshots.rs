use std::collections::{BTreeMap, HashMap, HashSet};

use deskfleet_model::{AgentSessionId, agent::*};
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect, QueryTrait,
    TransactionTrait,
    sea_query::{Alias, Cond, Expr, ExprTrait, Func, JoinType, Order, Query, SelectStatement},
};
use serde::Serialize;

use super::{queries, scoped_sessions};
use crate::{
    LocalCatalog, StoreError,
    entities::{
        agent_command, agent_elicitation, agent_input, agent_permission, agent_run, agent_session,
        agent_turn, workspace_session,
    },
};

// Keep SQLite bind counts bounded even for callers that read the entire registration.
pub(super) const QUERY_PAGE: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCleanupTurn {
    pub state: TurnState,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
}

/// Lightweight per-session facts for worktree cleanup without hydrating full snapshots.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCleanupState {
    pub session: AgentSessionRecord,
    pub busy: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_input_created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_turn: Option<AgentCleanupTurn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_user_actor: Option<AgentActor>,
}

impl LocalCatalog {
    /// Closing an idle runtime must not hydrate its previous conversation.
    pub async fn agent_pending_requests(
        &self,
        id: AgentSessionId,
    ) -> Result<
        Option<(
            AgentSessionRecord,
            Vec<AgentPermission>,
            Vec<AgentElicitation>,
        )>,
        StoreError,
    > {
        let db = self.catalog.database().begin().await?;
        let Some(session) = super::scoped_session(&db, self.machine.id.as_i64(), id).await? else {
            db.commit().await?;
            return Ok(None);
        };
        let mut permissions = queries::permissions(&[id.as_i64()]);
        permissions.and_where(agent_permission::Column::State.eq("pending"));
        let mut elicitations = queries::elicitations(&[id.as_i64()]);
        elicitations.and_where(agent_elicitation::Column::State.eq("pending"));
        let permissions = queries::records(&db, permissions).await?;
        let elicitations = queries::records(&db, elicitations).await?;
        db.commit().await?;
        Ok(Some((session, permissions, elicitations)))
    }

    /// Return each existing, machine-owned Session once in request order, consistently within each page.
    pub async fn agent_snapshots(
        &self,
        ids: &[AgentSessionId],
    ) -> Result<Vec<AgentSnapshot>, StoreError> {
        let mut result = Vec::new();
        let mut seen = HashSet::new();
        let ids: Vec<_> = ids.iter().copied().filter(|id| seen.insert(*id)).collect();
        for page in ids.chunks(QUERY_PAGE) {
            let db = self.catalog.database().begin().await?;
            result.extend(snapshots(&db, self.machine.id.as_i64(), page, &HashSet::new()).await?);
            db.commit().await?;
        }
        Ok(result)
    }

    /// Return lightweight worktree cleanup facts without deserializing full Session snapshots.
    pub async fn agent_cleanup_states(
        &self,
        ids: &[AgentSessionId],
    ) -> Result<Vec<AgentCleanupState>, StoreError> {
        let mut result = Vec::new();
        let mut seen = HashSet::new();
        let ids: Vec<_> = ids.iter().copied().filter(|id| seen.insert(*id)).collect();
        for page in ids.chunks(QUERY_PAGE) {
            let query = cleanup_states_query(self.machine.id.as_i64(), page);
            let rows = self.catalog.database().query_all(&query).await?;
            let mut states = HashMap::with_capacity(rows.len());
            for row in rows {
                let session: AgentSessionRecord =
                    serde_json::from_str(&row.try_get::<String>("", "record_json")?)?;
                let has_active_turn: bool = row.try_get("", "has_active_turn")?;
                let active_run_state: Option<String> = row.try_get("", "active_run_state")?;
                let has_pending_input: bool = row.try_get("", "has_pending_input")?;
                let has_dispatching_input: bool = row.try_get("", "has_dispatching_input")?;
                let has_uncertain_input: bool = row.try_get("", "has_uncertain_input")?;
                let has_pending_permission: bool = row.try_get("", "has_pending_permission")?;
                let has_pending_elicitation: bool = row.try_get("", "has_pending_elicitation")?;
                let busy = has_active_turn
                    || matches!(active_run_state.as_deref(), Some("starting" | "stopping"))
                    || has_pending_input
                    || has_dispatching_input
                    || has_uncertain_input
                    || has_pending_permission
                    || has_pending_elicitation;
                let latest_input_created_at: Option<String> =
                    row.try_get("", "latest_input_created_at")?;
                let latest_turn = row
                    .try_get::<Option<String>>("", "latest_turn_json")?
                    .map(|json| serde_json::from_str::<AgentTurn>(&json))
                    .transpose()?
                    .map(|turn| AgentCleanupTurn {
                        state: turn.state,
                        started_at: turn.started_at,
                        ended_at: turn.ended_at,
                    });
                let first_user_actor = row
                    .try_get::<Option<String>>("", "first_user_actor_json")?
                    .map(|json| serde_json::from_str::<AgentActor>(&json))
                    .transpose()?;
                let id = session.id;
                states.insert(
                    id,
                    AgentCleanupState {
                        session,
                        busy,
                        latest_input_created_at,
                        latest_turn,
                        first_user_actor,
                    },
                );
            }
            result.extend(page.iter().filter_map(|id| states.remove(id)));
        }
        Ok(result)
    }

    /// Only Sessions with interrupted provisioning or outstanding work need recovery at startup.
    pub async fn agent_recovery_ids(&self) -> Result<Vec<AgentSessionId>, StoreError> {
        let sessions = agent_session::Column::SessionId;
        let pending = Cond::any()
            .add(agent_session::Column::Lifecycle.eq("provisioning"))
            .add(sessions.in_subquery(with_state(
                agent_run::Entity,
                agent_run::Column::SessionId,
                agent_run::Column::State,
                &["starting", "running", "stopping"],
            )))
            .add(sessions.in_subquery(with_state(
                agent_turn::Entity,
                agent_turn::Column::SessionId,
                agent_turn::Column::State,
                &["starting", "running", "cancelling"],
            )))
            .add(sessions.in_subquery(with_state(
                agent_input::Entity,
                agent_input::Column::SessionId,
                agent_input::Column::State,
                &["dispatching"],
            )))
            .add(sessions.in_subquery(with_state(
                agent_permission::Entity,
                agent_permission::Column::SessionId,
                agent_permission::Column::State,
                &["pending"],
            )))
            .add(sessions.in_subquery(with_state(
                agent_elicitation::Entity,
                agent_elicitation::Column::SessionId,
                agent_elicitation::Column::State,
                &["pending"],
            )));
        let mut query = scoped_sessions(self.machine.id.as_i64(), sessions);
        query
            .cond_where(pending)
            .order_by((agent_session::Entity, sessions), sea_orm::Order::Asc);
        self.catalog
            .database()
            .query_all(&query)
            .await?
            .into_iter()
            .map(|row| Ok(AgentSessionId::from(row.try_get::<i64>("", "session_id")?)))
            .collect()
    }

    /// Original actors from the earliest canonical create/fork receipt, including legacy Sessions.
    pub async fn agent_creation_actors(
        &self,
        ids: &[AgentSessionId],
    ) -> Result<BTreeMap<AgentSessionId, AgentActor>, StoreError> {
        let mut actors = BTreeMap::new();
        for page in ids.chunks(QUERY_PAGE) {
            let json = || Expr::col((agent_command::Entity, agent_command::Column::RecordJson));
            // Legacy receipts keep the method and actor inside SQLite JSON.
            let query = Query::select()
                .column((agent_command::Entity, agent_command::Column::SessionId))
                .expr_as(
                    Func::cust("json_extract").arg(json()).arg("$.actor"),
                    Alias::new("actor"),
                )
                .from(agent_command::Entity)
                .join(
                    JoinType::InnerJoin,
                    workspace_session::Entity,
                    Expr::col((agent_command::Entity, agent_command::Column::SessionId))
                        .equals((workspace_session::Entity, workspace_session::Column::Id)),
                )
                .and_where(workspace_session::Column::MachineId.eq(self.machine.id.as_i64()))
                .and_where(
                    agent_command::Column::SessionId.is_in(page.iter().map(|id| id.as_i64())),
                )
                .and_where(agent_command::Column::IsCanonical.eq(true))
                .and_where(
                    Func::cust("json_extract")
                        .arg(json())
                        .arg("$.method")
                        .is_in(["_deskfleet/session/create", "_deskfleet/session/fork"]),
                )
                .order_by(
                    (agent_command::Entity, agent_command::Column::SessionId),
                    sea_orm::Order::Asc,
                )
                .order_by(
                    (agent_command::Entity, agent_command::Column::Id),
                    sea_orm::Order::Asc,
                )
                .to_owned();
            for row in self.catalog.database().query_all(&query).await? {
                let id = row.try_get::<i64>("", "session_id")?.into();
                if let std::collections::btree_map::Entry::Vacant(slot) = actors.entry(id) {
                    slot.insert(serde_json::from_str(&row.try_get::<String>("", "actor")?)?);
                }
            }
        }
        Ok(actors)
    }
}

fn with_state<E: EntityTrait>(
    _: E,
    session: E::Column,
    state: E::Column,
    states: &[&str],
) -> SelectStatement {
    E::find()
        .select_only()
        .column(session)
        .filter(state.is_in(states.iter().copied()))
        .into_query()
}

pub(super) fn cleanup_states_query(machine: i64, ids: &[AgentSessionId]) -> SelectStatement {
    let owner = (agent_session::Entity, agent_session::Column::SessionId);
    let active_turn = Query::select()
        .expr(Expr::Constant(1.into()))
        .from(agent_turn::Entity)
        .and_where(Expr::col(agent_turn::Column::SessionId).equals(owner))
        .and_where(super::runtime::active_turns())
        .to_owned();
    let active_run_state =
        Query::select()
            .column(agent_run::Column::State)
            .from(agent_run::Entity)
            .and_where(Expr::col(agent_run::Column::SessionId).equals(owner))
            .and_where(Expr::col(agent_run::Column::State).is_in(
                ["starting", "running", "stopping"].map(|state| Expr::Constant(state.into())),
            ))
            .limit(1)
            .to_owned();
    let has_input_state = |state: &'static str| {
        Query::select()
            .expr(Expr::Constant(1.into()))
            .from(agent_input::Entity)
            .and_where(Expr::col(agent_input::Column::SessionId).equals(owner))
            .and_where(Expr::col(agent_input::Column::State).eq(Expr::Constant(state.into())))
            .to_owned()
    };
    let pending_permission = Query::select()
        .expr(Expr::Constant(1.into()))
        .from(agent_permission::Entity)
        .and_where(Expr::col(agent_permission::Column::SessionId).equals(owner))
        .and_where(Expr::col(agent_permission::Column::State).eq(Expr::Constant("pending".into())))
        .to_owned();
    let pending_elicitation = Query::select()
        .expr(Expr::Constant(1.into()))
        .from(agent_elicitation::Entity)
        .and_where(Expr::col(agent_elicitation::Column::SessionId).equals(owner))
        .and_where(Expr::col(agent_elicitation::Column::State).eq(Expr::Constant("pending".into())))
        .to_owned();
    let latest_input_created_at = Query::select()
        .expr(
            Func::cust("json_extract")
                .arg(Expr::col(agent_input::Column::RecordJson))
                .arg(Expr::Constant("$.createdAt".into())),
        )
        .from(agent_input::Entity)
        .and_where(Expr::col(agent_input::Column::SessionId).equals(owner))
        .order_by(agent_input::Column::AcceptedSeq, Order::Desc)
        .order_by(agent_input::Column::Id, Order::Desc)
        .limit(1)
        .to_owned();
    let latest_turn = Query::select()
        .column(agent_turn::Column::RecordJson)
        .from(agent_turn::Entity)
        .and_where(Expr::col(agent_turn::Column::SessionId).equals(owner))
        .order_by(agent_turn::Column::Id, Order::Desc)
        .limit(1)
        .to_owned();
    let first_user_actor = Query::select()
        .expr(
            Func::cust("json_extract")
                .arg(Expr::col(agent_input::Column::RecordJson))
                .arg(Expr::Constant("$.author".into())),
        )
        .from(agent_input::Entity)
        .and_where(Expr::col(agent_input::Column::SessionId).equals(owner))
        .and_where(
            Func::cust("json_extract")
                .arg(Expr::col(agent_input::Column::RecordJson))
                .arg(Expr::Constant("$.author.kind".into()))
                .eq(Expr::Constant("user".into())),
        )
        .and_where(
            Func::cust("json_extract")
                .arg(Expr::col(agent_input::Column::RecordJson))
                .arg(Expr::Constant("$.author.userId".into()))
                .is_not_null(),
        )
        .and_where(
            Func::cust("json_extract")
                .arg(Expr::col(agent_input::Column::RecordJson))
                .arg(Expr::Constant("$.author.userId".into()))
                .ne(Expr::Constant("".into())),
        )
        .order_by(agent_input::Column::AcceptedSeq, Order::Asc)
        .order_by(agent_input::Column::Id, Order::Asc)
        .limit(1)
        .to_owned();

    scoped_sessions(machine, agent_session::Column::RecordJson)
        .and_where(Expr::col(owner).is_in(ids.iter().map(|id| id.as_i64())))
        .expr_as(Expr::exists(active_turn), Alias::new("has_active_turn"))
        .expr_as(active_run_state, Alias::new("active_run_state"))
        .expr_as(
            Expr::exists(has_input_state("pending")),
            Alias::new("has_pending_input"),
        )
        .expr_as(
            Expr::exists(has_input_state("dispatching")),
            Alias::new("has_dispatching_input"),
        )
        .expr_as(
            Expr::exists(has_input_state("uncertain")),
            Alias::new("has_uncertain_input"),
        )
        .expr_as(
            Expr::exists(pending_permission),
            Alias::new("has_pending_permission"),
        )
        .expr_as(
            Expr::exists(pending_elicitation),
            Alias::new("has_pending_elicitation"),
        )
        .expr_as(
            latest_input_created_at,
            Alias::new("latest_input_created_at"),
        )
        .expr_as(latest_turn, Alias::new("latest_turn_json"))
        .expr_as(first_user_actor, Alias::new("first_user_actor_json"))
        .to_owned()
}

pub(super) async fn snapshots(
    db: &impl ConnectionTrait,
    machine: i64,
    ids: &[AgentSessionId],
    omit_details: &HashSet<AgentSessionId>,
) -> Result<Vec<AgentSnapshot>, StoreError> {
    let sessions: Vec<AgentSessionRecord> = queries::records(
        db,
        scoped_sessions(machine, agent_session::Column::RecordJson)
            .and_where(agent_session::Column::SessionId.is_in(ids.iter().map(|id| id.as_i64())))
            .to_owned(),
    )
    .await?;
    let scoped: Vec<i64> = sessions.iter().map(|session| session.id.as_i64()).collect();
    let mut snapshots: HashMap<_, _> = sessions
        .into_iter()
        .map(|session| {
            (
                session.id,
                AgentSnapshot {
                    session,
                    runs: Vec::new(),
                    inputs: Vec::new(),
                    turns: Vec::new(),
                    permissions: Vec::new(),
                    elicitations: Vec::new(),
                },
            )
        })
        .collect();
    if !scoped.is_empty() {
        let runs = agent_run::Entity::find()
            .select_only()
            .column(agent_run::Column::RecordJson)
            .filter(agent_run::Column::SessionId.is_in(scoped.iter().copied()))
            .order_by_asc(agent_run::Column::SessionId)
            .order_by_asc(agent_run::Column::Generation)
            .into_query();
        for run in queries::records::<AgentRun>(db, runs).await? {
            if let Some(snapshot) = snapshots.get_mut(&run.session_id) {
                snapshot.runs.push(run);
            }
        }
        for turn in queries::records::<AgentTurn>(db, queries::turns(&scoped)).await? {
            if let Some(snapshot) = snapshots.get_mut(&turn.session_id) {
                snapshot.turns.push(turn);
            }
        }
    }
    let details: Vec<_> = snapshots
        .keys()
        .filter(|id| !omit_details.contains(*id))
        .map(|id| id.as_i64())
        .collect();
    if !details.is_empty() {
        for input in queries::records::<AgentInput>(db, queries::inputs(&details)).await? {
            if let Some(snapshot) = snapshots.get_mut(&input.session_id) {
                snapshot.inputs.push(input);
            }
        }
        for permission in
            queries::records::<AgentPermission>(db, queries::permissions(&details)).await?
        {
            if let Some(snapshot) = snapshots.get_mut(&permission.session_id) {
                snapshot.permissions.push(permission);
            }
        }
        for elicitation in
            queries::records::<AgentElicitation>(db, queries::elicitations(&details)).await?
        {
            if let Some(snapshot) = snapshots.get_mut(&elicitation.session_id) {
                snapshot.elicitations.push(elicitation);
            }
        }
    }
    Ok(ids.iter().filter_map(|id| snapshots.remove(id)).collect())
}
