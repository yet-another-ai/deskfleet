use super::{lifecycle, page, validate_page};
use crate::{
    ControlStore, Error, MachineAuth, Result,
    entities::{cp_catalogs as catalogs, cp_session_heads as heads, cp_sessions as sessions},
    json_query, resource_id,
};
use sea_orm::{
    ConnectionTrait, TransactionTrait,
    sea_query::{
        Alias, BinOper, Expr, ExprTrait, OnConflict, Order, Query, extension::postgres::PgExpr,
    },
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
        let tx = self.db.begin().await?;
        lifecycle::lock_registration(&tx, registration, Some(&auth.token_hash)).await?;
        let inventory = crate::one_query(
            &tx,
            Query::select()
                .expr_as(
                    Expr::col(catalogs::Column::Snapshot)
                        .get_json_field(Expr::Constant("sessionIds".into())),
                    Alias::new("ids"),
                )
                .from(catalogs::Entity)
                .and_where(Expr::col(catalogs::Column::RegistrationId).eq(registration)),
        )
        .await?;
        let ids: Value = inventory.try_get("", "ids")?;
        let members: std::collections::HashSet<_> = ids
            .as_array()
            .ok_or(Error::NotFound)?
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let mut accepted = Vec::new();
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
            resource_id(id)?;
            if !members.contains(id) {
                continue;
            }
            let seq = row["session"]["lastEventSeq"]
                .as_str()
                .and_then(|s| s.parse::<i64>().ok())
                .filter(|s| *s >= 0)
                .ok_or(Error::Invalid("invalid Session sequence"))?;
            accepted.push(id.to_owned());
            insert.values_panic([
                registration.into(),
                id.to_owned().into(),
                seq.into(),
                row.into(),
            ]);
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
        let inventory = Query::select()
            .expr(
                Expr::col(catalogs::Column::Snapshot)
                    .get_json_field(Expr::Constant("sessionIds".into())),
            )
            .from(catalogs::Entity)
            .and_where(Expr::col(catalogs::Column::RegistrationId).eq(registration))
            .to_owned();
        let mut query = Query::select();
        query
            .expr_as(Expr::col(Listing::Summary), Alias::new("record"))
            .from(Listing::Table)
            .and_where(Expr::col(Listing::RegistrationId).eq(registration))
            // PostgreSQL JSONB membership has no PgBinOper variant.
            .and_where(
                Expr::from(inventory).binary(BinOper::Custom("?"), Expr::col(Listing::SessionId)),
            );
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
