use std::collections::{BTreeMap, HashMap, HashSet};

use deskfleet_model::{AgentSessionId, agent::*};
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect, QueryTrait,
    TransactionTrait,
    sea_query::{Alias, Cond, Expr, ExprTrait, Func, JoinType, Query, SelectStatement},
};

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
