//! Capture a consistent first upload page for several Sessions in one SQLite read transaction.

use std::collections::{BTreeMap, HashSet};

use deskfleet_model::{
    AgentSequence, AgentSessionId,
    agent::{AgentCommand, AgentEvent, AgentSnapshot},
};
use sea_orm::{
    ConnectionTrait, TransactionTrait,
    sea_query::{Condition, Expr, ExprTrait, Order, Query},
};
use serde::{Deserialize, Serialize};

use super::{scoped_sessions, snapshots::snapshots};
use crate::{
    LocalCatalog, StoreError,
    entities::{
        agent_command as commands, agent_event as events, agent_session as sessions,
        workspace_session as owners,
    },
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCursor {
    pub after_seq: AgentSequence,
    pub after_revision: AgentSequence,
    /// The first page commits the snapshot before later event pages arrive.
    pub snapshot_seq: Option<AgentSequence>,
}

impl HistoryCursor {
    fn snapshot_base(&self) -> AgentSequence {
        self.snapshot_seq.unwrap_or(self.after_seq)
    }
}

#[derive(Serialize)]
pub struct HistoryCapture {
    /// Acknowledged base for a metadata and activity patch. When present,
    /// the three content-bearing lists in snapshot are intentionally empty.
    #[serde(rename = "baseSeq", skip_serializing_if = "Option::is_none")]
    pub base_seq: Option<AgentSequence>,
    pub snapshot: AgentSnapshot,
    pub events: Vec<AgentEvent>,
    pub commands: Vec<AgentCommand>,
    pub revision: AgentSequence,
}

impl LocalCatalog {
    pub async fn agent_history_captures(
        &self,
        cursors: BTreeMap<AgentSessionId, HistoryCursor>,
    ) -> Result<Vec<HistoryCapture>, StoreError> {
        if cursors.len() > 16
            || cursors.values().any(|c| {
                c.after_seq.as_i64() < 0
                    || c.after_revision.as_i64() < -1
                    || c.snapshot_base().as_i64() < 0
            })
        {
            return Err(StoreError::InvalidAgent("invalid history capture page"));
        }
        let tx = self.catalog.database().begin().await?;
        let ids: Vec<_> = cursors.keys().copied().collect();
        let mut captures = BTreeMap::new();
        let mut after_sequences = BTreeMap::new();
        let mut receipt_filter = Condition::any();
        // Classify before fetching any potentially large rows. A committed
        // snapshot can already contain details from outstanding event pages.
        let mut omit_details = HashSet::new();
        if cursors.values().any(|c| c.snapshot_base().as_i64() > 0) {
            let query = scoped_sessions(self.machine.id.as_i64(), sessions::Column::SessionId)
                .column((sessions::Entity, sessions::Column::DetailSeq))
                .and_where(
                    Expr::col((sessions::Entity, sessions::Column::SessionId))
                        .is_in(ids.iter().map(|id| id.as_i64())),
                )
                .to_owned();
            for row in tx.query_all(&query).await? {
                let id = AgentSessionId::from(row.try_get::<i64>("", "session_id")?);
                let base = cursors[&id].snapshot_base().as_i64();
                if base > 0 && base >= row.try_get::<i64>("", "detail_seq")? {
                    omit_details.insert(id);
                }
            }
        }
        // Only IDs returned by the machine-scoped snapshot query may select child rows.
        for snapshot in snapshots(&tx, self.machine.id.as_i64(), &ids, &omit_details).await? {
            let id = snapshot.session.id;
            let cursor = &cursors[&id];
            after_sequences.insert(id, cursor.after_seq);
            receipt_filter = receipt_filter.add(
                Expr::col(commands::Column::SessionId)
                    .eq(id.as_i64())
                    .and(Expr::col(commands::Column::Revision).gt(cursor.after_revision.as_i64())),
            );
            captures.insert(
                id,
                HistoryCapture {
                    base_seq: omit_details.contains(&id).then_some(cursor.snapshot_base()),
                    snapshot,
                    commands: Vec::new(),
                    events: Vec::new(),
                    revision: cursor.after_revision,
                },
            );
        }
        if !captures.is_empty() {
            for (id, events) in event_pages(&tx, self.machine.id.as_i64(), &after_sequences).await?
            {
                captures.get_mut(&id).expect("scoped event").events = events;
            }
            let rows = tx
                .query_all(
                    Query::select()
                        .columns([
                            commands::Column::SessionId,
                            commands::Column::Revision,
                            commands::Column::RecordJson,
                        ])
                        .from(commands::Entity)
                        .cond_where(receipt_filter)
                        .order_by(commands::Column::SessionId, Order::Asc)
                        .order_by(commands::Column::Revision, Order::Asc)
                        .order_by(commands::Column::Id, Order::Asc),
                )
                .await?;
            for row in rows {
                let id = AgentSessionId::from(row.try_get::<i64>("", "session_id")?);
                let capture = captures.get_mut(&id).expect("scoped receipt");
                capture.revision = AgentSequence::from(row.try_get::<i64>("", "revision")?);
                capture.commands.push(serde_json::from_str(
                    &row.try_get::<String>("", "record_json")?,
                )?);
            }
        }
        tx.commit().await?;
        Ok(captures.into_values().collect())
    }

    pub async fn agent_history_pages(
        &self,
        cursors: BTreeMap<AgentSessionId, AgentSequence>,
    ) -> Result<BTreeMap<AgentSessionId, Vec<AgentEvent>>, StoreError> {
        if cursors.len() > 16 || cursors.values().any(|seq| seq.as_i64() < 0) {
            return Err(StoreError::InvalidAgent("invalid history event page"));
        }
        event_pages(self.catalog.database(), self.machine.id.as_i64(), &cursors).await
    }
}

async fn event_pages(
    db: &impl ConnectionTrait,
    machine: i64,
    cursors: &BTreeMap<AgentSessionId, AgentSequence>,
) -> Result<BTreeMap<AgentSessionId, Vec<AgentEvent>>, StoreError> {
    let mut pages = BTreeMap::new();
    if cursors.is_empty() {
        return Ok(pages);
    }
    let mut ranges = Condition::any();
    for (id, after) in cursors {
        let after = after.as_i64();
        // Journal sequences are contiguous. Bound each index range independently.
        ranges = ranges.add(
            Expr::col(events::Column::SessionId)
                .eq(id.as_i64())
                .and(Expr::col(events::Column::Seq).gt(after))
                .and(Expr::col(events::Column::Seq).lte(after.saturating_add(200))),
        );
    }
    let owners = Query::select()
        .column(owners::Column::Id)
        .from(owners::Entity)
        .and_where(Expr::col(owners::Column::MachineId).eq(machine))
        .to_owned();
    let rows = db
        .query_all(
            Query::select()
                .columns([events::Column::SessionId, events::Column::RecordJson])
                .from(events::Entity)
                .and_where(Expr::col(events::Column::SessionId).in_subquery(owners))
                .cond_where(ranges)
                .order_by(events::Column::SessionId, Order::Asc)
                .order_by(events::Column::Seq, Order::Asc),
        )
        .await?;
    for row in rows {
        let id = AgentSessionId::from(row.try_get::<i64>("", "session_id")?);
        pages
            .entry(id)
            .or_insert_with(Vec::new)
            .push(serde_json::from_str(
                &row.try_get::<String>("", "record_json")?,
            )?);
    }
    Ok(pages)
}
