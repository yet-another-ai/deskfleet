//! Coalesced publication obligations, written inside each domain transaction.
//! Session bodies and the command ledger remain in their original tables.
use deskfleet_model::MachineId;
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect, Set,
    sea_query::OnConflict,
};
use serde_json::{Value, json};

use crate::{
    LocalCatalog, StoreError,
    entities::sync_outbox::{self, Column, Entity},
};

#[derive(Default)]
pub(crate) struct Dirty {
    pub events: Option<i64>,
    pub head: Option<i64>,
    pub receipt: Option<i64>,
}

impl Dirty {
    pub async fn record(
        self,
        db: &impl ConnectionTrait,
        machine_id: i64,
        session_id: i64,
    ) -> Result<(), StoreError> {
        // SQLite allocates excluded.version even on conflict. Update only
        // changed streams: receiving a command must not erase an unsent head.
        let mut conflict = OnConflict::columns([Column::MachineId, Column::SessionId]);
        conflict.update_column(Column::Version);
        if self.events.is_some() {
            conflict.update_column(Column::EventSeq);
        }
        if self.head.is_some() {
            conflict.update_column(Column::HeadSeq);
        }
        if self.receipt.is_some() {
            conflict.update_column(Column::ReceiptRevision);
        }
        Entity::insert(sync_outbox::ActiveModel {
            machine_id: Set(machine_id),
            session_id: Set(session_id),
            event_seq: Set(self.events),
            head_seq: Set(self.head),
            receipt_revision: Set(self.receipt),
            ..Default::default()
        })
        .on_conflict(conflict)
        .exec_without_returning(db)
        .await?;
        Ok(())
    }
}

pub(crate) async fn catalog(
    db: &impl ConnectionTrait,
    machine_id: MachineId,
) -> Result<(), StoreError> {
    Dirty::default().record(db, machine_id.as_i64(), 0).await
}

pub(crate) async fn remove(
    db: &impl ConnectionTrait,
    machine_id: MachineId,
    session_id: i64,
) -> Result<(), StoreError> {
    Entity::delete_many()
        .filter(Column::MachineId.eq(machine_id.as_i64()))
        .filter(Column::SessionId.eq(session_id))
        .exec(db)
        .await?;
    catalog(db, machine_id).await
}

impl LocalCatalog {
    /// Stable keyset order means even a permanently failing first Session
    /// cannot prevent discovering later work. Start at -1 to include catalog.
    pub async fn agent_sync_outbox(
        &self,
        after: i64,
        limit: u32,
    ) -> Result<Vec<Value>, StoreError> {
        if after < -1 || !(1..=128).contains(&limit) {
            return Err(StoreError::InvalidAgent("invalid sync outbox page"));
        }
        let rows = Entity::find()
            .filter(Column::MachineId.eq(self.machine.id.as_i64()))
            .filter(Column::SessionId.gt(after))
            .order_by_asc(Column::SessionId)
            .limit(u64::from(limit))
            .all(self.catalog.database())
            .await?;
        Ok(rows
            .into_iter()
            .map(|row| {
                json!({
                    "version":row.version.to_string(), "sessionId":row.session_id.to_string(),
                    "eventSeq":row.event_seq.map(|n| n.to_string()),
                    "headSeq":row.head_seq.map(|n| n.to_string()),
                    "receiptRevision":row.receipt_revision.map(|n| n.to_string()),
                })
            })
            .collect())
    }

    /// Compare-and-delete only the exact versions covered by Central ACKs.
    pub async fn agent_sync_ack(&self, versions: Vec<i64>) -> Result<(), StoreError> {
        if versions.is_empty() || versions.len() > 128 {
            return Err(StoreError::InvalidAgent(
                "invalid sync outbox acknowledgement",
            ));
        }
        Entity::delete_many()
            .filter(Column::MachineId.eq(self.machine.id.as_i64()))
            .filter(Column::Version.is_in(versions))
            .exec(self.catalog.database())
            .await?;
        Ok(())
    }
}
