use crate::entities::{
    cp_catalogs as catalogs, cp_commands as commands, cp_events as events,
    cp_machine_registrations as registrations, cp_sessions as sessions,
};
use crate::{ControlStore, Error, Result, json_query, now_ms, one_query, resource_id, timestamp};
use sea_orm::{
    EntityTrait, Set, TransactionTrait,
    sea_query::{
        Alias, BinOper, Expr, ExprTrait, Func, JoinType, OnConflict, Order, Query, SelectStatement,
        WindowStatement, extension::postgres::PgExpr,
    },
};

mod cleanup;
mod command_storage;
mod event_storage;
mod heads;
mod lifecycle;
mod purge;
mod sync;
mod viewer;
mod work;
pub use cleanup::{LegacyHistoryCounts, LegacyHistoryCursor};
pub use purge::PurgedHistoryCounts;
use serde_json::{Value, json};
pub use sync::HistoryUpload;

impl ControlStore {
    pub async fn save_catalog(
        &self,
        machine_id: &str,
        revision: &str,
        snapshot: Value,
        providers: Value,
    ) -> Result<()> {
        self.replace_catalog(machine_id, None, revision, snapshot, providers)
            .await?;
        Ok(())
    }

    pub async fn save_machine_catalog(
        &self,
        auth: &crate::MachineAuth,
        revision: &str,
        snapshot: Value,
        providers: Value,
    ) -> Result<bool> {
        self.replace_catalog(
            &auth.machine.id,
            Some(&auth.token_hash),
            revision,
            snapshot,
            providers,
        )
        .await
    }

    async fn replace_catalog(
        &self,
        machine_id: &str,
        token_hash: Option<&str>,
        revision: &str,
        snapshot: Value,
        providers: Value,
    ) -> Result<bool> {
        let registration = resource_id(machine_id)?;
        let revision = resource_id(revision)?;
        let complete = snapshot.get("sessionIds").map(|ids| {
            ids.as_array()
                .is_some_and(|ids| ids.iter().all(Value::is_string))
        });
        let tx = self.db.begin().await?;
        lifecycle::lock_registration(&tx, registration, token_hash).await?;
        // Let PostgreSQL check the revision under the catalog row lock,
        // including competing first inserts. The trigger applies only its
        // membership delta before we look for newly removed content.
        let changed = catalogs::Entity::insert(catalogs::ActiveModel {
            registration_id: Set(registration),
            snapshot: Set(snapshot),
            providers: Set(providers),
            observed_at: Set(now_ms()),
            inventory_revision: Set(revision),
            ..Default::default()
        })
        .on_conflict(
            OnConflict::column(catalogs::Column::RegistrationId)
                .update_columns([
                    catalogs::Column::Snapshot,
                    catalogs::Column::Providers,
                    catalogs::Column::ObservedAt,
                    catalogs::Column::InventoryRevision,
                ])
                .action_and_where(
                    Expr::col((catalogs::Entity, catalogs::Column::InventoryRevision)).lt(
                        Expr::col((Alias::new("excluded"), catalogs::Column::InventoryRevision)),
                    ),
                )
                .to_owned(),
        )
        .exec_without_returning(&tx)
        .await?;
        if changed == 0 {
            tx.commit().await?;
            return Ok(false);
        }
        match complete {
            Some(true) => lifecycle::mark_removed(&tx, registration).await?,
            Some(false) => return Err(Error::Invalid("invalid Session inventory")),
            None => {}
        }
        lifecycle::confirm_registration(&tx, registration, token_hash).await?;
        tx.commit().await?;
        Ok(true)
    }
    pub async fn catalog(&self, machine_id: &str) -> Result<Value> {
        let row = one_query(
            &self.db,
            Query::select()
                .columns([
                    catalogs::Column::Snapshot,
                    catalogs::Column::InventoryRevision,
                    catalogs::Column::Providers,
                    catalogs::Column::ObservedAt,
                ])
                .column((registrations::Entity, registrations::Column::MachineId))
                .from(catalogs::Entity)
                .join(
                    JoinType::InnerJoin,
                    registrations::Entity,
                    Expr::col((registrations::Entity, registrations::Column::Id)).eq(Expr::col((
                        catalogs::Entity,
                        catalogs::Column::RegistrationId,
                    ))),
                )
                .and_where(
                    Expr::col((catalogs::Entity, catalogs::Column::RegistrationId))
                        .eq(resource_id(machine_id)?),
                ),
        )
        .await?;
        let mut snapshot: Value = row.try_get("", "snapshot")?;
        if let Some(object) = snapshot.as_object_mut() {
            let revision: i64 = row.try_get("", "inventory_revision")?;
            object.insert("inventoryRevision".into(), revision.to_string().into());
        }
        Ok(json!({
            "machineId": row.try_get::<i64>("", "machine_id")?.to_string(),
            "snapshot": snapshot,
            "providers": row.try_get::<Value>("", "providers")?,
            "lastObservedAt": timestamp(row.try_get("", "observed_at")?),
        }))
    }
    pub async fn sessions(
        &self,
        machine_id: &str,
        after: i64,
        limit: u32,
        archive: &str,
    ) -> Result<Value> {
        validate_page(after, limit)?;
        if !matches!(archive, "all" | "active" | "archiving" | "archived") {
            return Err(Error::Invalid("invalid archive state filter"));
        }
        // Filter by the daemon inventory before pagination: retained history cannot
        // restore a Session removed from its catalog.
        let mut query = session_summaries(resource_id(machine_id)?);
        query
            .and_where(
                Expr::col(sessions::Column::SessionId)
                    .cast_as("bigint")
                    .gt(after),
            )
            .order_by_expr(
                Expr::col(sessions::Column::SessionId).cast_as("bigint"),
                Order::Asc,
            )
            .limit(u64::from(limit + 1));
        if archive != "all" {
            query.and_where(
                Expr::col(sessions::Column::Summary)
                    .binary(
                        BinOper::Custom("#>>"),
                        Expr::Constant("{session,archiveState}".into()),
                    )
                    .eq(archive),
            );
        }
        let rows = json_query(&self.db, &query).await?;
        Ok(page(rows, limit, "sessions", "/session/id"))
    }
    pub async fn session_summary(&self, machine_id: &str, session_id: &str) -> Result<Value> {
        let rows = json_query(
            &self.db,
            session_summaries(resource_id(machine_id)?)
                .and_where(Expr::col(sessions::Column::SessionId).eq(session_id)),
        )
        .await?;
        Ok(json!({"sessions": rows}))
    }
    pub async fn session_snapshot(&self, machine_id: &str, session_id: &str) -> Result<Value> {
        self.read_snapshot(
            machine_id,
            session_id,
            Expr::col(sessions::Column::Snapshot),
        )
        .await
    }

    /// A retained viewer gets the same outline as a compact daemon subscription.
    /// Project before crossing the database connection, including for offline hosts.
    pub async fn viewer_snapshot(&self, machine_id: &str, session_id: &str) -> Result<Value> {
        let key = |name: &'static str| Expr::Constant(name.into());
        let field = |name| Expr::col(sessions::Column::Snapshot).get_json_field(key(name));
        // SeaQuery lacks WITH ORDINALITY and ordered JSONB aggregation. The
        // expression takes one JSON array and has no access to other Sessions.
        let inputs =
            Expr::cust_with_exprs(include_str!("history/viewer_inputs.sql"), [field("inputs")]);
        let runs = Func::cust("jsonb_path_query_array")
            .arg(field("runs"))
            .arg(key("$[last]"));
        let mut projection = Func::cust("jsonb_build_object")
            .arg(key("compact"))
            .arg(true)
            .arg(key("inputs"))
            .arg(inputs)
            .arg(key("runs"))
            .arg(Func::coalesce([Expr::from(runs), Expr::val(json!([]))]));
        for name in ["session", "turns", "permissions", "elicitations"] {
            projection = projection.arg(key(name)).arg(field(name));
        }
        self.read_snapshot(machine_id, session_id, projection.into())
            .await
    }

    async fn read_snapshot(
        &self,
        machine_id: &str,
        session_id: &str,
        projection: Expr,
    ) -> Result<Value> {
        let row = one_query(
            &self.db,
            Query::select()
                .expr_as(projection, sessions::Column::Snapshot)
                .columns([sessions::Column::EventSeq, sessions::Column::ObservedAt])
                .from(sessions::Entity)
                .and_where(Expr::col(sessions::Column::RegistrationId).eq(resource_id(machine_id)?))
                .and_where(Expr::col(sessions::Column::SessionId).eq(session_id))
                .and_where(Expr::col(sessions::Column::DeletedAt).is_null()),
        )
        .await?;
        Ok(
            json!({"snapshot":row.try_get::<Value>("","snapshot")?,"lastEventSeq":row.try_get::<i64>("","event_seq")?.to_string(),"lastObservedAt":timestamp(row.try_get("","observed_at")?)}),
        )
    }
    pub async fn events(
        &self,
        machine_id: &str,
        session_id: &str,
        after: i64,
        limit: u32,
    ) -> Result<Value> {
        self.event_page(machine_id, session_id, after, limit, None)
            .await
    }

    /// Read only a bounded suffix of the requested range for the temporary
    /// display while the authoritative daemon subscription is attaching.
    pub async fn preview_events(
        &self,
        machine_id: &str,
        session_id: &str,
        after: i64,
        limit: u32,
    ) -> Result<Value> {
        self.event_page(machine_id, session_id, after, limit, Some((true, None)))
            .await
    }

    pub async fn viewer_events(
        &self,
        machine_id: &str,
        session_id: &str,
        after: i64,
        limit: u32,
        index: u32,
        tail: bool,
    ) -> Result<Value> {
        if index > 0 && limit != 1 {
            return Err(Error::Invalid("history content page requires one event"));
        }
        self.event_page(
            machine_id,
            session_id,
            after,
            limit,
            Some((tail, Some(index))),
        )
        .await
    }

    async fn event_page(
        &self,
        machine_id: &str,
        session_id: &str,
        after: i64,
        limit: u32,
        window: Option<(bool, Option<u32>)>,
    ) -> Result<Value> {
        if after < 0 || limit == 0 || limit > 1000 {
            return Err(Error::Invalid("invalid history cursor or limit"));
        }
        // Keep the page and watermark on one MVCC snapshot. JSON (not JSONB)
        // preserves escaped NUL in originals. SeaQuery has no ordered-aggregate
        // argument API, so only that expression's syntax is supplied explicitly.
        let machine = resource_id(machine_id)?;
        let event_page = Query::select()
            .columns([
                events::Column::Seq,
                events::Column::Record,
                events::Column::RecordOriginal,
            ])
            .from(events::Entity)
            .and_where(Expr::col(events::Column::RegistrationId).eq(machine))
            .and_where(Expr::col(events::Column::SessionId).eq(session_id))
            .and_where(Expr::col(events::Column::Seq).gt(after))
            .order_by(events::Column::Seq, Order::Asc)
            .limit(u64::from(limit))
            .to_owned();
        let mut aggregate = Query::select();
        aggregate.expr(Expr::cust_with_exprs(
            "json_agg($1 ORDER BY $2)",
            [
                Func::coalesce([
                    Expr::col((Alias::new("page"), events::Column::RecordOriginal)),
                    Expr::col((Alias::new("page"), events::Column::Record)).cast_as("text"),
                ])
                .cast_as("json"),
                Expr::col((Alias::new("page"), events::Column::Seq)),
            ],
        ));
        if let Some((tail, part)) = window {
            // Limit before the window so even a million-event turn sizes at
            // most one page. A single oversized row defers to the daemon's
            // paged viewer instead of crossing the preview connection.
            let body = Func::coalesce([
                Expr::col(events::Column::RecordOriginal),
                Expr::col(events::Column::Record).cast_as("text"),
            ]);
            let sized = Query::select()
                .columns([
                    events::Column::Seq,
                    events::Column::Record,
                    events::Column::RecordOriginal,
                ])
                .expr_window_as(
                    Func::sum(Func::cust(Alias::new("octet_length")).arg(body.clone())),
                    WindowStatement::new()
                        .order_by(
                            events::Column::Seq,
                            if tail { Order::Desc } else { Order::Asc },
                        )
                        .to_owned(),
                    Alias::new("page_bytes"),
                )
                .from_subquery(event_page, Alias::new("range"))
                .to_owned();
            let bytes = Expr::col(Alias::new("page_bytes"));
            let mut fits = bytes.clone().lte(256 * 1024);
            if part.is_some() {
                // A contiguous viewer must make progress even on a single
                // oversized event. Project only its requested part below.
                fits = fits.or(bytes.eq(Func::cust(Alias::new("octet_length")).arg(body)));
            }
            aggregate
                .from_subquery(sized, Alias::new("page"))
                .and_where(fits);
        } else {
            aggregate.from_subquery(event_page, Alias::new("page"));
        }
        let row = one_query(
            &self.db,
            Query::select()
                .column(sessions::Column::EventSeq)
                .expr_as(
                    // Keep the aggregate as text until its size is known.
                    // Decoding a single oversized event can dominate a request.
                    Func::coalesce([Expr::from(aggregate), Expr::val("[]").cast_as("json")])
                        .cast_as("text"),
                    Alias::new("events"),
                )
                .from(sessions::Entity)
                .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
                .and_where(Expr::col(sessions::Column::SessionId).eq(session_id))
                .and_where(Expr::col(sessions::Column::DeletedAt).is_null()),
        )
        .await?;
        let watermark: i64 = row.try_get("", "event_seq")?;
        let records: String = row.try_get("", "events")?;
        let events = work::page(records, window.and_then(|(_, index)| index)).await?;
        let mut page = json!({"lastEventSeq":watermark.to_string()});
        page["events"] = events;
        Ok(page)
    }
    pub async fn commands(
        &self,
        machine_id: &str,
        session_id: &str,
        after: i64,
        limit: u32,
    ) -> Result<Value> {
        validate_page(after, limit)?;
        let mut rows = json_query(
            &self.db,
            Query::select()
                .column(commands::Column::Record)
                .from(commands::Entity)
                .and_where(Expr::col(commands::Column::RegistrationId).eq(resource_id(machine_id)?))
                .and_where(Expr::exists(lifecycle::active_session(
                    resource_id(machine_id)?,
                    Expr::val(session_id),
                )))
                .and_where(
                    Expr::col(commands::Column::Record)
                        .cast_json_field(Expr::Constant("sessionId".into()))
                        .eq(session_id),
                )
                .and_where(
                    Expr::col(commands::Column::CommandId)
                        .cast_as("bigint")
                        .gt(after),
                )
                .order_by_expr(
                    Expr::col(commands::Column::CommandId).cast_as("bigint"),
                    Order::Asc,
                )
                .limit(u64::from(limit + 1)),
        )
        .await?;
        rows.iter_mut().for_each(command_storage::compact);
        Ok(page(rows, limit, "commands", "/id"))
    }
    pub async fn command_by_operation(&self, machine_id: &str, operation: &str) -> Result<Value> {
        let row = one_query(
            &self.db,
            Query::select()
                .column(commands::Column::Record)
                .from(commands::Entity)
                .and_where(Expr::col(commands::Column::RegistrationId).eq(resource_id(machine_id)?))
                .and_where(Expr::exists(lifecycle::active_session(
                    resource_id(machine_id)?,
                    Expr::col((commands::Entity, commands::Column::Record))
                        .cast_json_field(Expr::Constant("sessionId".into())),
                )))
                .and_where(
                    Expr::col(commands::Column::Record)
                        .cast_json_field(Expr::Constant("operationId".into()))
                        .eq(operation),
                )
                .and_where(
                    Expr::col(commands::Column::Record)
                        .cast_json_field(Expr::Constant("isCanonical".into()))
                        .eq("true"),
                )
                .limit(1),
        )
        .await?;
        let mut command: Value = row.try_get("", "record")?;
        command_storage::compact(&mut command);
        Ok(command)
    }
}

fn session_summaries(machine: i64) -> SelectStatement {
    Query::select()
        .expr_as(Expr::col(sessions::Column::Summary), Alias::new("record"))
        .from(sessions::Entity)
        .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
        .and_where(Expr::col(sessions::Column::DeletedAt).is_null())
        .and_where(Expr::exists(lifecycle::member(
            machine,
            Expr::col((sessions::Entity, sessions::Column::SessionId)),
        )))
        .to_owned()
}

fn validate_page(after: i64, limit: u32) -> Result<()> {
    if after < 0 || limit == 0 || limit > 1000 {
        return Err(Error::Invalid("invalid cursor or limit"));
    }
    Ok(())
}
fn page(mut rows: Vec<Value>, limit: u32, key: &str, id_path: &str) -> Value {
    let has_more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let cursor = has_more
        .then(|| rows.last().and_then(|row| row.pointer(id_path)).cloned())
        .flatten();
    let mut result = json!({key:rows});
    if let Some(cursor) = cursor {
        result["nextCursor"] = cursor;
    }
    result
}
