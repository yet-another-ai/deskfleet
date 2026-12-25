//! Compact activity and receipt watermarks. Never load a conversation body here.
use super::scoped_sessions;
use crate::{
    LocalCatalog, StoreError,
    entities::{
        agent_command as commands, agent_elicitation as questions, agent_permission as permissions,
        agent_session as sessions, agent_turn as turns,
    },
};
use deskfleet_model::AgentSessionId;
use sea_orm::{
    ConnectionTrait, TransactionTrait,
    sea_query::{Alias, Expr, ExprTrait, Func, Query},
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

impl LocalCatalog {
    /// The handshake passes no IDs for a registration-wide comparison.
    /// Subsequent activity reads select only the changed Sessions.
    pub async fn agent_sync_index(&self, ids: &[AgentSessionId]) -> Result<Vec<Value>, StoreError> {
        let tx = self.catalog.database().begin().await?;
        let machine = self.machine.id.as_i64();
        let mut rows = BTreeMap::new();
        let mut selection = scoped_sessions(machine, sessions::Column::RecordJson);
        let mut owners = scoped_sessions(machine, sessions::Column::SessionId);
        if !ids.is_empty() {
            let filter = Expr::col((sessions::Entity, sessions::Column::SessionId))
                .is_in(ids.iter().map(|id| id.as_i64()));
            selection.and_where(filter.clone());
            owners.and_where(filter);
        }
        selection.column((sessions::Entity, sessions::Column::SessionId));
        for row in tx.query_all(&selection).await? {
            let id: i64 = row.try_get("", "session_id")?;
            let session: Value = serde_json::from_str(&row.try_get::<String>("", "record_json")?)?;
            rows.insert(id, json!({"session":session,"commandRevision":"-1","turns":[],"permissions":[],"elicitations":[]}));
        }
        for row in tx
            .query_all(
                Query::select()
                    .column(commands::Column::SessionId)
                    .expr_as(
                        Func::max(Expr::col(commands::Column::Revision)),
                        Alias::new("revision"),
                    )
                    .from(commands::Entity)
                    .and_where(Expr::col(commands::Column::SessionId).in_subquery(owners.clone()))
                    .group_by_col(commands::Column::SessionId),
            )
            .await?
        {
            let id: i64 = row.try_get("", "session_id")?;
            if let Some(entry) = rows.get_mut(&id) {
                entry["commandRevision"] = row.try_get::<i64>("", "revision")?.to_string().into();
            }
        }
        let mut active = Query::select();
        active
            .columns([
                turns::Column::SessionId,
                turns::Column::Id,
                turns::Column::State,
            ])
            .from(turns::Entity)
            .and_where(Expr::col(turns::Column::State).is_in(["starting", "running", "cancelling"]))
            .and_where(Expr::col(turns::Column::SessionId).in_subquery(owners.clone()));
        let mut permission = Query::select();
        permission
            .columns([
                permissions::Column::SessionId,
                permissions::Column::Id,
                permissions::Column::State,
            ])
            .expr_as(
                Func::cust("json_extract")
                    .arg(Expr::col(permissions::Column::RecordJson))
                    .arg("$.createdAt"),
                Alias::new("created_at"),
            )
            .from(permissions::Entity)
            .and_where(Expr::col(permissions::Column::State).eq("pending"))
            .and_where(Expr::col(permissions::Column::SessionId).in_subquery(owners.clone()));
        let mut question = Query::select();
        question
            .columns([
                questions::Column::SessionId,
                questions::Column::Id,
                questions::Column::State,
            ])
            .expr_as(
                Func::cust("json_extract")
                    .arg(Expr::col(questions::Column::RecordJson))
                    .arg("$.createdAt"),
                Alias::new("created_at"),
            )
            .from(questions::Entity)
            .and_where(Expr::col(questions::Column::State).eq("pending"))
            .and_where(Expr::col(questions::Column::SessionId).in_subquery(owners));
        for (name, query) in [
            ("turns", active),
            ("permissions", permission),
            ("elicitations", question),
        ] {
            for row in tx.query_all(&query).await? {
                let id: i64 = row.try_get("", "session_id")?;
                if let Some(entry) = rows.get_mut(&id) {
                    // The sidebar only needs to know whether each kind of work exists.
                    let mut item = json!({"id":row.try_get::<i64>("","id")?.to_string(),"state":row.try_get::<String>("","state")?});
                    if name != "turns" {
                        item["createdAt"] = row.try_get::<String>("", "created_at")?.into();
                    }
                    entry[name] = json!([item]);
                }
            }
        }
        tx.commit().await?;
        Ok(rows.into_values().collect())
    }
}
