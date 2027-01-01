//! Per-user synchronized settings documents. Authentication and document
//! validation belong to the HTTP handlers; storage only keeps one revisioned
//! document per user and kind.
use crate::entities::cp_cloud_sync as sync;
use crate::{ControlStore, Error, Result, now_ms, timestamp};
use sea_orm::sea_query::{Expr, OnConflict};
use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, QuerySelect, Set, TransactionTrait};
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncRecord {
    pub document: Option<Value>,
    pub revision: i64,
    pub updated_at: Option<String>,
}

fn kind(value: &str) -> Result<&str> {
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(Error::Invalid("invalid cloud sync document kind"));
    }
    Ok(value)
}

impl ControlStore {
    pub async fn read_cloud_sync(
        &self,
        user_id: &str,
        document_kind: &str,
    ) -> Result<CloudSyncRecord> {
        let document_kind = kind(document_kind)?;
        let row = sync::Entity::find_by_id((user_id.to_owned(), document_kind.to_owned()))
            .one(&self.db)
            .await?;
        Ok(match row {
            Some(row) => CloudSyncRecord {
                document: Some(row.document),
                revision: row.revision,
                updated_at: Some(timestamp(row.updated_at)),
            },
            None => CloudSyncRecord {
                document: None,
                revision: 0,
                updated_at: None,
            },
        })
    }

    /// Replace a user's document when `expected_revision` matches the stored
    /// revision, then advance its revision. The row lock serializes concurrent
    /// writers across API instances.
    pub async fn save_cloud_sync(
        &self,
        user_id: &str,
        document_kind: &str,
        document: Value,
        expected_revision: i64,
    ) -> Result<CloudSyncRecord> {
        let document_kind = kind(document_kind)?;
        if expected_revision < 0 {
            return Err(Error::Invalid("invalid cloud sync revision"));
        }
        let tx = self.db.begin().await?;
        let now = now_ms();
        if expected_revision == 0 {
            sync::Entity::insert(sync::ActiveModel {
                user_id: Set(user_id.to_owned()),
                kind: Set(document_kind.to_owned()),
                document: Set(json!([])),
                revision: Set(0),
                updated_at: Set(0),
            })
            .on_conflict(
                OnConflict::columns([sync::Column::UserId, sync::Column::Kind])
                    .do_nothing()
                    .to_owned(),
            )
            .exec_without_returning(&tx)
            .await?;
        }
        let row = sync::Entity::find_by_id((user_id.to_owned(), document_kind.to_owned()))
            .lock_exclusive()
            .one(&tx)
            .await?
            .ok_or(Error::Conflict("cloud sync revision mismatch"))?;
        if row.revision != expected_revision {
            return Err(Error::Conflict("cloud sync revision mismatch"));
        }
        let revision = row
            .revision
            .checked_add(1)
            .ok_or(Error::Conflict("cloud sync revision overflow"))?;
        sync::Entity::update_many()
            .col_expr(sync::Column::Document, Expr::val(document.clone()))
            .col_expr(sync::Column::Revision, Expr::val(revision))
            .col_expr(sync::Column::UpdatedAt, Expr::val(now))
            .filter(sync::Column::UserId.eq(user_id))
            .filter(sync::Column::Kind.eq(document_kind))
            .exec(&tx)
            .await?;
        tx.commit().await?;
        Ok(CloudSyncRecord {
            document: Some(document),
            revision,
            updated_at: Some(timestamp(now)),
        })
    }
}
