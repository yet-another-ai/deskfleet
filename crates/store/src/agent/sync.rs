//! Capture a consistent first upload page for several Sessions in one SQLite read transaction.

use std::collections::{BTreeMap, HashSet};

use deskfleet_model::{
    AgentCommandId, AgentSequence, AgentSessionId,
    agent::{AgentCommand, AgentEvent, AgentSnapshot},
};
use sea_orm::{
    ConnectionTrait, TransactionTrait,
    sea_query::{Alias, Condition, Expr, ExprTrait, Func, Order, Query},
};
use serde::{Deserialize, Serialize};

use super::{queries, scoped_sessions, snapshots::snapshots};
use crate::{
    LocalCatalog, StoreError,
    entities::{
        agent_command as commands, agent_elicitation, agent_event as events, agent_input,
        agent_permission, agent_run, agent_session as sessions, agent_turn,
        workspace_session as owners,
    },
};

// Reserve space for the envelope and serialization differences. Snapshots,
// individual events and individual receipts are atomic on the wire.
const SNAPSHOT_BYTES: i64 = 2 * 1024 * 1024;
const PAGE_BYTES: u32 = 2 * 1024 * 1024;
const PAGE_ROWS: u32 = 200;
// The server rejects a single request above 64 MiB. Reserve envelope space
// and reject impossible records before they cross the native boundary.
const MAX_RECORD_BYTES: i64 = 64 * 1024 * 1024 - 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCursor {
    pub after_seq: AgentSequence,
    pub after_revision: AgentSequence,
    pub snapshot_seq: Option<AgentSequence>,
}

impl HistoryCursor {
    fn snapshot_base(&self) -> AgentSequence {
        self.snapshot_seq.unwrap_or(self.after_seq)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCapture {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_seq: Option<AgentSequence>,
    pub snapshot: AgentSnapshot,
    pub events: Vec<AgentEvent>,
    pub commands: Vec<AgentCommand>,
    pub revision: AgentSequence,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_receipt: Option<ReceiptCursor>,
}

/// Migrated receipts can share revision zero. The ID tie-breaker is private to
/// the current replay. Only the complete high-water mark is acknowledged.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptCursor {
    pub after_revision: AgentSequence,
    pub after_id: Option<AgentCommandId>,
    pub through: AgentSequence,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptPage {
    pub commands: Vec<AgentCommand>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_receipt: Option<ReceiptCursor>,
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
        let machine = self.machine.id.as_i64();
        let mut omit_details = HashSet::new();
        let mut ids = Vec::new();
        let mut after_sequences = BTreeMap::new();
        let mut budget = SNAPSHOT_BYTES;
        let query = scoped_sessions(machine, sessions::Column::SessionId)
            .column((sessions::Entity, sessions::Column::DetailSeq))
            .expr_as(
                Func::cust("length").arg(
                    Expr::col((sessions::Entity, sessions::Column::RecordJson)).cast_as("blob"),
                ),
                Alias::new("bytes"),
            )
            .and_where(
                Expr::col((sessions::Entity, sessions::Column::SessionId))
                    .is_in(cursors.keys().map(|id| id.as_i64())),
            )
            .to_owned();
        for row in tx.query_all(&query).await? {
            let id = AgentSessionId::from(row.try_get::<i64>("", "session_id")?);
            let base = cursors[&id].snapshot_base().as_i64();
            if base > 0 && base >= row.try_get::<i64>("", "detail_seq")? {
                omit_details.insert(id);
            }
            ids.push(id);
            after_sequences.insert(id, cursors[&id].after_seq);
            budget -= row.try_get::<i64>("", "bytes")?;
        }
        if !ids.is_empty() {
            // Size only the lists that the detail watermark actually needs.
            // Reject an oversized group before materializing it. The caller
            // subdivides it, just as for an unreadable Session.
            let details: Vec<_> = ids
                .iter()
                .filter(|id| !omit_details.contains(id))
                .copied()
                .collect();
            macro_rules! charge {
                ($entity:ident, $ids:expr) => {
                    if !$ids.is_empty() {
                        let size = Func::cust("length")
                            .arg(Expr::col($entity::Column::RecordJson).cast_as("blob"));
                        let row = tx
                            .query_one(
                                Query::select()
                                    .expr_as(Func::sum(size.add(1)), Alias::new("bytes"))
                                    .from($entity::Entity)
                                    .and_where(
                                        Expr::col($entity::Column::SessionId)
                                            .is_in($ids.iter().map(|id| id.as_i64())),
                                    ),
                            )
                            .await?
                            .expect("aggregate returns one row");
                        budget -= row.try_get::<Option<i64>>("", "bytes")?.unwrap_or_default();
                        if budget < 0 && ids.len() > 1 {
                            return Err(StoreError::InvalidAgent(
                                "split oversized history snapshots",
                            ));
                        }
                        if SNAPSHOT_BYTES - budget > MAX_RECORD_BYTES {
                            return Err(StoreError::InvalidAgent(
                                "history snapshot exceeds upload limit",
                            ));
                        }
                    }
                };
            }
            charge!(agent_run, ids);
            charge!(agent_turn, ids);
            charge!(agent_input, details);
            charge!(agent_permission, details);
            charge!(agent_elicitation, details);
        }
        let mut pages = if budget < 0 {
            BTreeMap::new()
        } else {
            event_pages(&tx, machine, &after_sequences, true).await?
        };
        let mut captures = Vec::new();
        let bytes = PAGE_BYTES / ids.len().max(1) as u32;
        for snapshot in snapshots(&tx, machine, &ids, &omit_details).await? {
            let id = snapshot.session.id;
            let cursor = &cursors[&id];
            let after = cursor.after_revision.as_i64();
            let through = tx
                .query_one(
                    Query::select()
                        .column(commands::Column::Revision)
                        .from(commands::Entity)
                        .and_where(Expr::col(commands::Column::SessionId).eq(id.as_i64()))
                        .order_by(commands::Column::Revision, Order::Desc)
                        .limit(1),
                )
                .await?
                .map(|row| row.try_get::<i64>("", "revision"))
                .transpose()?
                .unwrap_or(after);
            let through = std::cmp::max(after, through);
            let receipts = if budget < 0 && through > after {
                ReceiptPage {
                    commands: Vec::new(),
                    next_receipt: Some(ReceiptCursor {
                        after_revision: after.into(),
                        after_id: None,
                        through: through.into(),
                    }),
                }
            } else {
                receipt_page(&tx, id, after, None, through, bytes, true).await?
            };
            captures.push(HistoryCapture {
                base_seq: omit_details.contains(&id).then_some(cursor.snapshot_base()),
                snapshot,
                commands: receipts.commands,
                next_receipt: receipts.next_receipt,
                revision: through.into(),
                events: pages.remove(&id).unwrap_or_default(),
            });
        }
        tx.commit().await?;
        captures.sort_by_key(|capture| capture.snapshot.session.id);
        Ok(captures)
    }

    pub async fn agent_history_receipts(
        &self,
        id: AgentSessionId,
        cursor: ReceiptCursor,
    ) -> Result<ReceiptPage, StoreError> {
        let tx = self.catalog.database().begin().await?;
        let query = scoped_sessions(self.machine.id.as_i64(), sessions::Column::SessionId)
            .and_where(Expr::col((sessions::Entity, sessions::Column::SessionId)).eq(id.as_i64()))
            .to_owned();
        if tx.query_one(&query).await?.is_none() {
            return Err(StoreError::NotFound {
                kind: "agent session",
                id: id.as_i64(),
            });
        }
        let page = receipt_page(
            &tx,
            id,
            cursor.after_revision.as_i64(),
            cursor.after_id.map(|key| key.as_i64()),
            cursor.through.as_i64(),
            PAGE_BYTES,
            false,
        )
        .await?;
        tx.commit().await?;
        Ok(page)
    }

    pub async fn agent_history_pages(
        &self,
        cursors: BTreeMap<AgentSessionId, AgentSequence>,
    ) -> Result<BTreeMap<AgentSessionId, Vec<AgentEvent>>, StoreError> {
        if cursors.len() > 16 || cursors.values().any(|seq| seq.as_i64() < 0) {
            return Err(StoreError::InvalidAgent("invalid history event page"));
        }
        let tx = self.catalog.database().begin().await?;
        let pages = event_pages(&tx, self.machine.id.as_i64(), &cursors, false).await?;
        tx.commit().await?;
        Ok(pages)
    }
}

async fn receipt_page(
    db: &impl ConnectionTrait,
    id: AgentSessionId,
    after: i64,
    after_id: Option<i64>,
    through: i64,
    bytes: u32,
    first: bool,
) -> Result<ReceiptPage, StoreError> {
    use commands::Column::{Id, RecordJson, Revision, SessionId};
    if through <= after && after_id.is_none() {
        return Ok(ReceiptPage {
            commands: Vec::new(),
            next_receipt: None,
        });
    }
    // Size an indexed prefix. The lookahead is just a key and a byte count,
    // never a deserialized command or an unbounded collection of JSON.
    let mut query = Query::select();
    query
        .columns([Revision, Id])
        .expr_as(
            Func::cust("length").arg(Expr::col(RecordJson).cast_as("blob")),
            Alias::new("bytes"),
        )
        .from(commands::Entity)
        .and_where(Expr::col(SessionId).eq(id.as_i64()))
        .and_where(Expr::col(Revision).lte(through))
        .order_by(Revision, Order::Asc)
        .order_by(Id, Order::Asc)
        .limit(u64::from(PAGE_ROWS) + 1);
    if let Some(key) = after_id {
        query
            .and_where(Expr::col(Revision).gte(after))
            .and_where(Expr::col(Revision).gt(after).or(Expr::col(Id).gt(key)));
    } else {
        query.and_where(Expr::col(Revision).gt(after));
    }
    let mut keys = Vec::new();
    let mut last = after;
    let mut next_receipt = None;
    let mut left = i64::from(bytes);
    for row in db.query_all(&query).await? {
        let size = row.try_get::<i64>("", "bytes")?;
        left -= size + 1;
        if let Some(&key) = keys.last() {
            if left < 0 || keys.len() == PAGE_ROWS as usize {
                next_receipt = Some(ReceiptCursor {
                    after_revision: last.into(),
                    after_id: Some(AgentCommandId::from(key)),
                    through: through.into(),
                });
                break;
            }
        } else if left < 0 {
            if size > MAX_RECORD_BYTES {
                return Err(StoreError::InvalidAgent(
                    "history receipt exceeds upload limit",
                ));
            }
            if first {
                next_receipt = Some(ReceiptCursor {
                    after_revision: after.into(),
                    after_id: None,
                    through: through.into(),
                });
                break;
            }
        }
        last = row.try_get("", "revision")?;
        keys.push(row.try_get::<i64>("", "id")?);
    }
    let commands = queries::records(
        db,
        Query::select()
            .column(RecordJson)
            .from(commands::Entity)
            .and_where(Expr::col(SessionId).eq(id.as_i64()))
            .and_where(Expr::col(Id).is_in(keys))
            .order_by(Revision, Order::Asc)
            .order_by(Id, Order::Asc)
            .to_owned(),
    )
    .await?;
    Ok(ReceiptPage {
        commands,
        next_receipt,
    })
}

async fn event_pages(
    db: &impl ConnectionTrait,
    machine: i64,
    cursors: &BTreeMap<AgentSessionId, AgentSequence>,
    first: bool,
) -> Result<BTreeMap<AgentSessionId, Vec<AgentEvent>>, StoreError> {
    let mut pages = BTreeMap::new();
    if cursors.is_empty() {
        return Ok(pages);
    }
    let bytes = PAGE_BYTES / cursors.len() as u32;
    let mut ranges = Condition::any();
    for (id, after) in cursors {
        let after = after.as_i64();
        ranges = ranges.add(
            Expr::col(events::Column::SessionId)
                .eq(id.as_i64())
                .and(Expr::col(events::Column::Seq).gt(after))
                .and(Expr::col(events::Column::Seq).lte(after.saturating_add(i64::from(PAGE_ROWS))))
                .and(
                    Expr::col(events::Column::Seq).in_subquery(queries::history_sequences(
                        id.as_i64(),
                        after,
                        PAGE_ROWS,
                        bytes,
                        false,
                    )),
                ),
        );
    }
    let owners = Query::select()
        .column(owners::Column::Id)
        .from(owners::Entity)
        .and_where(Expr::col(owners::Column::MachineId).eq(machine))
        .to_owned();
    let mut query = Query::select();
    query
        .from(events::Entity)
        .and_where(Expr::col(events::Column::SessionId).in_subquery(owners))
        .cond_where(ranges);
    let size = Func::cust("length").arg(Expr::col(events::Column::RecordJson).cast_as("blob"));
    let limit = if first || cursors.len() > 1 {
        i64::from(bytes)
    } else {
        MAX_RECORD_BYTES
    };
    if db
        .query_one(
            query
                .clone()
                .column(events::Column::Seq)
                .and_where(size.gt(limit))
                .limit(1),
        )
        .await?
        .is_some()
    {
        if cursors.len() > 1 {
            return Err(StoreError::InvalidAgent("split oversized history events"));
        }
        if first {
            return Ok(pages);
        }
        return Err(StoreError::InvalidAgent(
            "history event exceeds upload limit",
        ));
    }
    let rows = db
        .query_all(
            query
                .columns([events::Column::SessionId, events::Column::RecordJson])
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
