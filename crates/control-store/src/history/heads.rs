use super::{lifecycle, page, validate_page};
use crate::{
    ControlStore, Error, MachineAuth, Result,
    entities::{
        cp_catalog_members as members, cp_catalogs as catalogs, cp_session_heads as heads,
        cp_sessions as sessions,
    },
    json_query, resource_id,
};
use sea_orm::{
    ConnectionTrait, TransactionTrait,
    sea_query::{Alias, Expr, ExprTrait, OnConflict, Order, Query, extension::postgres::PgExpr},
};
use serde_json::{Value, json};

#[derive(Clone, Copy, sea_orm::DeriveIden)]
enum Listing {
    #[sea_orm(iden = "cp_session_listing")]
    Table,
    RegistrationId,
    SessionId,
    Summary,
}

impl ControlStore {
    pub async fn history_progress(&self, auth: &MachineAuth) -> Result<Vec<Value>> {
        let registration = resource_id(&auth.machine.id)?;
        let rows = self
            .db
            .query_all(
                Query::select()
                    .columns([
                        sessions::Column::SessionId,
                        sessions::Column::EventSeq,
                        sessions::Column::SnapshotSeq,
                        sessions::Column::ReceiptRevision,
                    ])
                    .from(sessions::Entity)
                    .and_where(Expr::col(sessions::Column::RegistrationId).eq(registration))
                    .and_where(Expr::col(sessions::Column::DeletedAt).is_null()),
            )
            .await?;
        rows.into_iter().map(|row| Ok(json!({
            "sessionId":row.try_get::<String>("","session_id")?,
            "lastEventSeq":row.try_get::<i64>("","event_seq")?.to_string(),
            "snapshotSeq":row.try_get::<i64>("","snapshot_seq")?.to_string(),
            "receiptRevision":row.try_get::<Option<i64>>("","receipt_revision")?.map(|r|r.to_string()),
        }))).collect()
    }

    pub async fn publish_session_heads(
        &self,
        auth: &MachineAuth,
        rows: Vec<Value>,
    ) -> Result<Vec<String>> {
        if rows.is_empty() || rows.len() > 100 {
            return Err(Error::Invalid("invalid Session summary count"));
        }
        let registration = resource_id(&auth.machine.id)?;
        let requested = rows
            .iter()
            .map(|row| {
                let id = row["session"]["id"]
                    .as_str()
                    .ok_or(Error::Invalid("missing Session ID"))?;
                resource_id(id)?;
                Ok(id)
            })
            .collect::<Result<Vec<_>>>()?;
        let tx = self.db.begin().await?;
        lifecycle::lock_registration(&tx, registration, Some(&auth.token_hash)).await?;
        // A batch may span many membership keys. Pin the catalog version
        // while writing its heads, avoiding lock inversion with removals.
        crate::one_query(
            &tx,
            Query::select()
                .expr(Expr::val(1))
                .from(catalogs::Entity)
                .and_where(Expr::col(catalogs::Column::RegistrationId).eq(registration))
                .and_where(Expr::col(catalogs::Column::InventoryComplete).eq(true))
                .lock_shared(),
        )
        .await?;
        let members = tx
            .query_all(
                Query::select()
                    .column(members::Column::SessionId)
                    .from(members::Entity)
                    .and_where(Expr::col(members::Column::RegistrationId).eq(registration))
                    .and_where(Expr::col(members::Column::SessionId).is_in(requested)),
            )
            .await?
            .into_iter()
            .map(|row| row.try_get::<String>("", "session_id"))
            .collect::<std::result::Result<std::collections::HashSet<_>, _>>()?;
        let mut accepted = Vec::new();
        let mut updates = Vec::new();
        let mut insert = Query::insert();
        insert.into_table(heads::Entity).columns([
            heads::Column::RegistrationId,
            heads::Column::SessionId,
            heads::Column::Seq,
            heads::Column::Summary,
        ]);
        for row in rows {
            let id = row["session"]["id"]
                .as_str()
                .ok_or(Error::Invalid("missing Session ID"))?;
            if !members.contains(id) {
                continue;
            }
            let seq = row["session"]["lastEventSeq"]
                .as_str()
                .and_then(|s| s.parse::<i64>().ok())
                .filter(|s| *s >= 0)
                .ok_or(Error::Invalid("invalid Session sequence"))?;
            accepted.push(id.to_owned());
            updates.push((id.to_owned(), seq, row));
        }
        // Concurrent head batches acquire overlapping keys in one order.
        updates.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (id, seq, row) in updates {
            insert.values_panic([registration.into(), id.into(), seq.into(), row.into()]);
        }
        if !accepted.is_empty() {
            insert.on_conflict(
                OnConflict::columns([heads::Column::RegistrationId, heads::Column::SessionId])
                    .update_columns([heads::Column::Summary, heads::Column::Seq])
                    .action_and_where(
                        Expr::col((heads::Entity, heads::Column::Seq))
                            .lt(Expr::col((Alias::new("excluded"), heads::Column::Seq))),
                    )
                    .to_owned(),
            );
            tx.execute(&insert).await?;
        }
        lifecycle::confirm_registration(&tx, registration, Some(&auth.token_hash)).await?;
        tx.commit().await?;
        Ok(accepted)
    }

    pub async fn sidebar_sessions(
        &self,
        machine: &str,
        id: Option<&str>,
        after: i64,
        limit: u32,
        archive: &str,
    ) -> Result<Value> {
        validate_page(after, limit)?;
        let registration = resource_id(machine)?;
        let mut query = Query::select();
        query
            .expr_as(Expr::col(Listing::Summary), Alias::new("record"))
            .from(Listing::Table)
            .and_where(Expr::col(Listing::RegistrationId).eq(registration))
            .and_where(Expr::exists(lifecycle::member(
                registration,
                Expr::col((Listing::Table, Listing::SessionId)),
            )));
        if let Some(id) = id {
            resource_id(id)?;
            query.and_where(Expr::col(Listing::SessionId).eq(id));
        } else {
            query
                .and_where(Expr::col(Listing::SessionId).cast_as("bigint").gt(after))
                .order_by_expr(Expr::col(Listing::SessionId).cast_as("bigint"), Order::Asc)
                .limit(u64::from(limit + 1));
        }
        if archive != "all" {
            if !matches!(archive, "active" | "archiving" | "archived") {
                return Err(Error::Invalid("invalid archive state filter"));
            }
            query.and_where(
                Expr::col(Listing::Summary)
                    .get_json_field(Expr::Constant("session".into()))
                    .cast_json_field(Expr::Constant("archiveState".into()))
                    .eq(archive),
            );
        }
        Ok(page(
            json_query(&self.db, &query).await?,
            limit,
            "sessions",
            "/session/id",
        ))
    }
}
