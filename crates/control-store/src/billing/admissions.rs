use super::team_limits;
use crate::entities::{
    cp_machine_registrations as registrations, cp_session_admissions as admissions,
    cp_sessions as sessions, cp_teams as teams,
};
use crate::{ControlStore, Error, Result, now_ms, one_query, resource_id};
use sea_orm::sea_query::{
    Alias, Asterisk, BinOper, Cond, Expr, ExprTrait, Func, JoinType, LockType, Order, Query,
    SelectStatement, UnionType,
};
use sea_orm::{ConnectionTrait, QueryResult, TransactionTrait};
use serde_json::{Value, json};

fn admission(row: QueryResult) -> Result<Value> {
    let id: String = row.try_get("", "id")?;
    Ok(
        json!({"admissionId":id,"generation":id,"status":row.try_get::<String>("","status")?,"sessionId":row.try_get::<Option<String>>("","session_id")?}),
    )
}

fn session_field(path: &'static str) -> Expr {
    // PostgreSQL's JSON path text-extraction operator is not exposed by PgBinOper.
    Expr::col((sessions::Entity, sessions::Column::Summary))
        .binary(BinOper::Custom("#>>"), Expr::Constant(path.into()))
}

fn session_generation() -> Expr {
    session_field("{session,admissionGeneration}")
}

fn session_unarchived() -> Cond {
    let state = session_field("{session,archiveState}");
    Cond::any()
        .add(state.clone().is_null())
        .add(state.ne("archived"))
}

pub(super) fn occupied_sessions(team: Expr) -> SelectStatement {
    // Unarchived Sessions occupy capacity until archived or deleted. A released
    // admission for the snapshot's generation frees capacity before history sync.
    let released_generation = Query::select()
        .expr(Expr::val(1))
        .from(admissions::Entity)
        .and_where(
            Expr::col((admissions::Entity, admissions::Column::RegistrationId)).eq(Expr::col((
                sessions::Entity,
                sessions::Column::RegistrationId,
            ))),
        )
        .and_where(
            Expr::col((admissions::Entity, admissions::Column::SessionId))
                .eq(Expr::col((sessions::Entity, sessions::Column::SessionId))),
        )
        .and_where(Expr::col((admissions::Entity, admissions::Column::Id)).eq(session_generation()))
        .and_where(Expr::col((admissions::Entity, admissions::Column::Status)).eq("released"))
        .to_owned();
    // Live admissions count until cp_sessions represents that exact generation
    // (or a deleted tombstone / legacy unarchived snapshot with no generation).
    let represented = Query::select()
        .expr(Expr::val(1))
        .from(sessions::Entity)
        .and_where(
            Expr::col((sessions::Entity, sessions::Column::RegistrationId)).eq(Expr::col((
                admissions::Entity,
                admissions::Column::RegistrationId,
            ))),
        )
        .and_where(
            Expr::col((sessions::Entity, sessions::Column::SessionId)).eq(Expr::col((
                admissions::Entity,
                admissions::Column::SessionId,
            ))),
        )
        .cond_where(
            Cond::any()
                .add(Expr::col((sessions::Entity, sessions::Column::DeletedAt)).is_not_null())
                .add(
                    session_generation()
                        .eq(Expr::col((admissions::Entity, admissions::Column::Id))),
                )
                .add(
                    Cond::all()
                        .add(session_unarchived())
                        .add(session_generation().is_null()),
                ),
        )
        .to_owned();
    let pending = Query::select()
        .column(admissions::Column::RegistrationId)
        .from(admissions::Entity)
        .and_where(Expr::col(admissions::Column::Status).ne("released"))
        .and_where(Expr::exists(represented).not())
        .to_owned();
    let occupied = Query::select()
        .column(sessions::Column::RegistrationId)
        .from(sessions::Entity)
        .and_where(Expr::col(sessions::Column::DeletedAt).is_null())
        .cond_where(session_unarchived())
        .and_where(Expr::exists(released_generation).not())
        .union(UnionType::All, pending)
        .to_owned();
    Query::select()
        .from_subquery(occupied, Alias::new("occupied"))
        .join(
            JoinType::InnerJoin,
            registrations::Entity,
            Expr::col((registrations::Entity, registrations::Column::Id)).eq(Expr::col((
                Alias::new("occupied"),
                admissions::Column::RegistrationId,
            ))),
        )
        .and_where(Expr::col((registrations::Entity, registrations::Column::TeamId)).eq(team))
        .to_owned()
}

impl ControlStore {
    /// History can arrive after a local commit or archive whose admission call was
    /// lost. Bind the Session ID on active snapshots and release archived generations.
    pub(crate) async fn sync_session_admission(
        &self,
        db: &impl ConnectionTrait,
        registration: i64,
        session_id: &str,
        generation: &str,
        archived: bool,
    ) -> Result<()> {
        let mut update = Query::update();
        update
            .table(admissions::Entity)
            .value(admissions::Column::SessionId, session_id)
            .and_where(Expr::col(admissions::Column::RegistrationId).eq(registration))
            .and_where(Expr::col(admissions::Column::Id).eq(generation))
            .and_where(Expr::col(admissions::Column::Status).ne("released"));
        if archived {
            update
                .value(admissions::Column::Status, "released")
                .cond_where(
                    Cond::any()
                        .add(Expr::col(admissions::Column::SessionId).is_null())
                        .add(Expr::col(admissions::Column::SessionId).eq(session_id)),
                );
        } else {
            update.and_where(Expr::col(admissions::Column::SessionId).is_null());
        }
        db.execute(&update).await?;
        Ok(())
    }

    /// The caller holds the Team lock, serializing reactivation with reservations.
    pub(crate) async fn check_registration_capacity(
        &self,
        db: &impl ConnectionTrait,
        team: i64,
        registration: i64,
    ) -> Result<()> {
        if let Some(limit) = team_limits(db, team, self.hosted, now_ms())
            .await?
            .max_active_sessions
        {
            let counts = one_query(
                db,
                occupied_sessions(Expr::val(team))
                    .expr_as(Expr::col(Asterisk).count(), "total")
                    .expr_as(
                        Func::count(
                            Expr::case(
                                Expr::col((registrations::Entity, registrations::Column::Id))
                                    .eq(registration),
                                1,
                            )
                            .finally(Option::<i32>::None),
                        ),
                        "returning",
                    )
                    .cond_where(
                        Cond::any()
                            .add(
                                Expr::col((registrations::Entity, registrations::Column::Revoked))
                                    .not(),
                            )
                            .add(
                                Expr::col((registrations::Entity, registrations::Column::Id))
                                    .eq(registration),
                            ),
                    ),
            )
            .await?;
            if counts.try_get::<i64>("", "returning")? > 0
                && counts.try_get::<i64>("", "total")? > limit
            {
                return Err(Error::Conflict("active_session_limit"));
            }
        }
        Ok(())
    }

    /// Reservation is durable until the owning daemon proves its result. No timeout
    /// can safely release an operation whose local commit is unknown.
    pub async fn reserve_session(
        &self,
        machine_id: &str,
        operation_id: &str,
        kind: &str,
        session_id: Option<&str>,
    ) -> Result<Value> {
        uuid::Uuid::parse_str(operation_id)
            .map_err(|_| Error::Invalid("operationId must be a UUID"))?;
        if !matches!(kind, "create" | "fork" | "restore")
            || (kind == "restore") != session_id.is_some()
        {
            return Err(Error::Invalid("invalid session admission"));
        }
        if let Some(id) = session_id {
            resource_id(id)?;
        }
        let machine = resource_id(machine_id)?;
        let tx = self.db.begin().await?;
        let team: i64 = one_query(
            &tx,
            Query::select()
                .column(registrations::Column::TeamId)
                .from(registrations::Entity)
                .and_where(Expr::col(registrations::Column::Id).eq(machine))
                .and_where(Expr::col(registrations::Column::Revoked).not()),
        )
        .await?
        .try_get("", "team_id")?;
        one_query(
            &tx,
            Query::select()
                .column(teams::Column::Id)
                .from(teams::Entity)
                .and_where(Expr::col(teams::Column::Id).eq(team))
                .lock(LockType::Update),
        )
        .await?;
        // Team precedes Machine locks, matching authorized Machine mutations.
        one_query(
            &tx,
            Query::select()
                .column(registrations::Column::Id)
                .from(registrations::Entity)
                .and_where(Expr::col(registrations::Column::Id).eq(machine))
                .and_where(Expr::col(registrations::Column::TeamId).eq(team))
                .and_where(Expr::col(registrations::Column::Revoked).not())
                .lock(LockType::Share),
        )
        .await?;
        if let Some(row) = tx
            .query_one(
                Query::select()
                    .column(Asterisk)
                    .from(admissions::Entity)
                    .and_where(Expr::col(admissions::Column::Id).eq(operation_id)),
            )
            .await?
        {
            if row.try_get::<i64>("", "registration_id")? != machine
                || row.try_get::<String>("", "kind")? != kind
                || row
                    .try_get::<Option<String>>("", "requested_session_id")?
                    .as_deref()
                    != session_id
            {
                return Err(Error::Conflict(
                    "operationId is already bound to another operation",
                ));
            }
            return admission(row);
        }
        if let Some(id) = session_id {
            // Release a stale admission from an archived Session (e.g., archived under an
            // earlier policy or whose release RPC was lost) so restore can reserve a fresh
            // generation without false conflict.
            let archived_generation = Query::select()
                .expr(Expr::val(1))
                .from(sessions::Entity)
                .and_where(
                    Expr::col((sessions::Entity, sessions::Column::RegistrationId)).eq(machine),
                )
                .and_where(Expr::col((sessions::Entity, sessions::Column::SessionId)).eq(id))
                .and_where(Expr::col((sessions::Entity, sessions::Column::DeletedAt)).is_null())
                .and_where(session_field("{session,archiveState}").eq("archived"))
                .and_where(
                    session_generation()
                        .eq(Expr::col((admissions::Entity, admissions::Column::Id))),
                )
                .to_owned();
            tx.execute(
                Query::update()
                    .table(admissions::Entity)
                    .value(admissions::Column::Status, "released")
                    .and_where(Expr::col(admissions::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(admissions::Column::SessionId).eq(id))
                    .and_where(Expr::col(admissions::Column::Status).ne("released"))
                    .and_where(Expr::exists(archived_generation)),
            )
            .await?;
            if tx
                .query_one(
                    Query::select()
                        .column(admissions::Column::Id)
                        .from(admissions::Entity)
                        .and_where(Expr::col(admissions::Column::RegistrationId).eq(machine))
                        .and_where(Expr::col(admissions::Column::SessionId).eq(id))
                        .and_where(Expr::col(admissions::Column::Status).ne("released")),
                )
                .await?
                .is_some()
            {
                return Err(Error::Conflict("session already has an active admission"));
            }
        }
        let limits = team_limits(&tx, team, self.hosted, now_ms()).await?;
        if let Some(limit) = limits.max_active_sessions {
            let count: i64 = one_query(
                &tx,
                occupied_sessions(Expr::val(team))
                    .expr_as(Expr::col(Asterisk).count(), "count")
                    .and_where(
                        Expr::col((registrations::Entity, registrations::Column::Revoked)).not(),
                    ),
            )
            .await?
            .try_get("", "count")?;
            if count >= limit {
                return Err(Error::Conflict("active_session_limit"));
            }
        }
        let row = one_query(
            &tx,
            Query::insert()
                .into_table(admissions::Entity)
                .columns([
                    admissions::Column::Id,
                    admissions::Column::TeamId,
                    admissions::Column::RegistrationId,
                    admissions::Column::Kind,
                    admissions::Column::RequestedSessionId,
                    admissions::Column::SessionId,
                    admissions::Column::Status,
                    admissions::Column::CreatedAt,
                ])
                .values_panic([
                    operation_id.into(),
                    team.into(),
                    machine.into(),
                    kind.into(),
                    session_id.into(),
                    session_id.into(),
                    "reserved".into(),
                    now_ms().into(),
                ])
                .returning_all(),
        )
        .await?;
        tx.commit().await?;
        admission(row)
    }

    pub async fn confirm_session_admission(
        &self,
        machine_id: &str,
        id: &str,
        generation: &str,
        session_id: &str,
    ) -> Result<Value> {
        if id != generation {
            return Err(Error::Conflict("stale admission generation"));
        }
        resource_id(session_id)?;
        let tx = self.db.begin().await?;
        let row = one_query(
            &tx,
            Query::select()
                .column((admissions::Entity, Asterisk))
                .from(admissions::Entity)
                .join(
                    JoinType::InnerJoin,
                    registrations::Entity,
                    Expr::col((registrations::Entity, registrations::Column::Id)).eq(Expr::col((
                        admissions::Entity,
                        admissions::Column::RegistrationId,
                    ))),
                )
                .and_where(Expr::col((admissions::Entity, admissions::Column::Id)).eq(id))
                .and_where(
                    Expr::col((admissions::Entity, admissions::Column::RegistrationId))
                        .eq(resource_id(machine_id)?),
                )
                .and_where(Expr::col((registrations::Entity, registrations::Column::Revoked)).not())
                .lock_with_tables(LockType::Update, [admissions::Entity]),
        )
        .await?;
        let status: String = row.try_get("", "status")?;
        let existing: Option<String> = row.try_get("", "session_id")?;
        if existing.as_deref().is_some_and(|value| value != session_id) {
            return Err(Error::Conflict("admission is bound to another session"));
        }
        if status == "released" {
            return if existing.as_deref() == Some(session_id) {
                admission(row)
            } else {
                Err(Error::Conflict("admission was already cancelled"))
            };
        }
        let row = one_query(
            &tx,
            Query::update()
                .table(admissions::Entity)
                .value(admissions::Column::Status, "committed")
                .value(admissions::Column::SessionId, session_id)
                .and_where(Expr::col(admissions::Column::Id).eq(id))
                .returning_all(),
        )
        .await?;
        tx.commit().await?;
        admission(row)
    }

    pub async fn cancel_session_admission(
        &self,
        machine_id: &str,
        id: &str,
        generation: &str,
    ) -> Result<()> {
        if id != generation {
            return Err(Error::Conflict("stale admission generation"));
        }
        let tx = self.db.begin().await?;
        let row = one_query(
            &tx,
            Query::select()
                .column(admissions::Column::Status)
                .from(admissions::Entity)
                .and_where(Expr::col(admissions::Column::Id).eq(id))
                .and_where(
                    Expr::col(admissions::Column::RegistrationId).eq(resource_id(machine_id)?),
                )
                .lock(LockType::Update),
        )
        .await?;
        if row.try_get::<String>("", "status")? == "committed" {
            return Err(Error::Conflict(
                "committed sessions require an archive or deletion acknowledgement",
            ));
        }
        tx.execute(
            Query::update()
                .table(admissions::Entity)
                .value(admissions::Column::Status, "released")
                .and_where(Expr::col(admissions::Column::Id).eq(id)),
        )
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn release_session_admission(
        &self,
        machine_id: &str,
        session_id: &str,
        generation: &str,
    ) -> Result<()> {
        // A release requires a durable local archive or deletion outcome. The
        // generation fences it from another admission for the same Session ID.
        self.db
            .execute(
                Query::update()
                    .table(admissions::Entity)
                    .value(admissions::Column::Status, "released")
                    .and_where(Expr::col(admissions::Column::Id).eq(generation))
                    .and_where(
                        Expr::col(admissions::Column::RegistrationId).eq(resource_id(machine_id)?),
                    )
                    .and_where(Expr::col(admissions::Column::SessionId).eq(session_id)),
            )
            .await?;
        Ok(())
    }

    pub async fn session_admissions(&self, machine_id: &str) -> Result<Vec<Value>> {
        self.db
            .query_all(
                Query::select()
                    .column((admissions::Entity, Asterisk))
                    .from(admissions::Entity)
                    .join(
                        JoinType::InnerJoin,
                        registrations::Entity,
                        Expr::col((registrations::Entity, registrations::Column::Id)).eq(
                            Expr::col((admissions::Entity, admissions::Column::RegistrationId)),
                        ),
                    )
                    .and_where(
                        Expr::col((admissions::Entity, admissions::Column::RegistrationId))
                            .eq(resource_id(machine_id)?),
                    )
                    .and_where(
                        Expr::col((admissions::Entity, admissions::Column::Status)).ne("released"),
                    )
                    .and_where(
                        Expr::col((registrations::Entity, registrations::Column::Revoked)).not(),
                    )
                    .order_by(
                        (admissions::Entity, admissions::Column::CreatedAt),
                        Order::Asc,
                    ),
            )
            .await?
            .into_iter()
            .map(admission)
            .collect()
    }

    /// Centrally archive an unarchived Session and release its generation so an
    /// offline Machine cannot pin Team active-session capacity. The owning daemon
    /// reconciles local checkout state when it reconnects.
    pub async fn force_archive_session(
        &self,
        registration_id: &str,
        session_id: &str,
    ) -> Result<Value> {
        resource_id(session_id)?;
        let machine = resource_id(registration_id)?;
        let tx = self.db.begin().await?;
        let team: i64 = one_query(
            &tx,
            Query::select()
                .column(registrations::Column::TeamId)
                .from(registrations::Entity)
                .and_where(Expr::col(registrations::Column::Id).eq(machine))
                .and_where(Expr::col(registrations::Column::Revoked).not()),
        )
        .await?
        .try_get("", "team_id")?;
        one_query(
            &tx,
            Query::select()
                .column(teams::Column::Id)
                .from(teams::Entity)
                .and_where(Expr::col(teams::Column::Id).eq(team))
                .lock(LockType::Update),
        )
        .await?;
        one_query(
            &tx,
            Query::select()
                .column(registrations::Column::Id)
                .from(registrations::Entity)
                .and_where(Expr::col(registrations::Column::Id).eq(machine))
                .and_where(Expr::col(registrations::Column::TeamId).eq(team))
                .and_where(Expr::col(registrations::Column::Revoked).not())
                .lock(LockType::Share),
        )
        .await?;
        let row = one_query(
            &tx,
            Query::select()
                .column(sessions::Column::Snapshot)
                .from(sessions::Entity)
                .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
                .and_where(Expr::col(sessions::Column::SessionId).eq(session_id))
                .and_where(Expr::col(sessions::Column::DeletedAt).is_null())
                .lock(LockType::Update),
        )
        .await?;
        let mut snapshot: Value = row.try_get("", "snapshot")?;
        let session = snapshot
            .get_mut("session")
            .and_then(Value::as_object_mut)
            .ok_or(Error::Invalid("session snapshot is missing session"))?;
        let state = session
            .get("archiveState")
            .and_then(Value::as_str)
            .unwrap_or("active");
        if state == "archived" {
            // Idempotent: still release any live admission for this Session.
        } else {
            session.insert("archiveState".into(), json!("archived"));
            tx.execute(
                Query::update()
                    .table(sessions::Entity)
                    .value(sessions::Column::Snapshot, snapshot.clone())
                    .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(sessions::Column::SessionId).eq(session_id)),
            )
            .await?;
        }
        tx.execute(
            Query::update()
                .table(admissions::Entity)
                .value(admissions::Column::Status, "released")
                .and_where(Expr::col(admissions::Column::RegistrationId).eq(machine))
                .and_where(Expr::col(admissions::Column::SessionId).eq(session_id))
                .and_where(Expr::col(admissions::Column::Status).ne("released")),
        )
        .await?;
        tx.commit().await?;
        Ok(json!({"sessionId": session_id, "archiveState": "archived"}))
    }

    /// Release reserved admissions that never bound a Session on this Machine.
    /// Explicit operator action only; elapsed time alone never frees capacity.
    pub async fn force_release_stale_admissions(&self, registration_id: &str) -> Result<Value> {
        let machine = resource_id(registration_id)?;
        let tx = self.db.begin().await?;
        let team: i64 = one_query(
            &tx,
            Query::select()
                .column(registrations::Column::TeamId)
                .from(registrations::Entity)
                .and_where(Expr::col(registrations::Column::Id).eq(machine))
                .and_where(Expr::col(registrations::Column::Revoked).not()),
        )
        .await?
        .try_get("", "team_id")?;
        one_query(
            &tx,
            Query::select()
                .column(teams::Column::Id)
                .from(teams::Entity)
                .and_where(Expr::col(teams::Column::Id).eq(team))
                .lock(LockType::Update),
        )
        .await?;
        one_query(
            &tx,
            Query::select()
                .column(registrations::Column::Id)
                .from(registrations::Entity)
                .and_where(Expr::col(registrations::Column::Id).eq(machine))
                .and_where(Expr::col(registrations::Column::TeamId).eq(team))
                .and_where(Expr::col(registrations::Column::Revoked).not())
                .lock(LockType::Share),
        )
        .await?;
        let result = tx
            .execute(
                Query::update()
                    .table(admissions::Entity)
                    .value(admissions::Column::Status, "released")
                    .and_where(Expr::col(admissions::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(admissions::Column::Status).eq("reserved"))
                    .and_where(Expr::col(admissions::Column::SessionId).is_null()),
            )
            .await?;
        tx.commit().await?;
        Ok(json!({"released": result.rows_affected()}))
    }

    /// Force-archive every retained unarchived Session on a Machine and release
    /// stranded reserved admissions. Frees Team capacity without revoking the Machine.
    pub async fn force_release_machine_capacity(&self, registration_id: &str) -> Result<Value> {
        let machine = resource_id(registration_id)?;
        let tx = self.db.begin().await?;
        let team: i64 = one_query(
            &tx,
            Query::select()
                .column(registrations::Column::TeamId)
                .from(registrations::Entity)
                .and_where(Expr::col(registrations::Column::Id).eq(machine))
                .and_where(Expr::col(registrations::Column::Revoked).not()),
        )
        .await?
        .try_get("", "team_id")?;
        one_query(
            &tx,
            Query::select()
                .column(teams::Column::Id)
                .from(teams::Entity)
                .and_where(Expr::col(teams::Column::Id).eq(team))
                .lock(LockType::Update),
        )
        .await?;
        one_query(
            &tx,
            Query::select()
                .column(registrations::Column::Id)
                .from(registrations::Entity)
                .and_where(Expr::col(registrations::Column::Id).eq(machine))
                .and_where(Expr::col(registrations::Column::TeamId).eq(team))
                .and_where(Expr::col(registrations::Column::Revoked).not())
                .lock(LockType::Share),
        )
        .await?;
        let rows = tx
            .query_all(
                Query::select()
                    .columns([sessions::Column::SessionId, sessions::Column::Snapshot])
                    .from(sessions::Entity)
                    .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(sessions::Column::DeletedAt).is_null())
                    .cond_where(session_unarchived())
                    .lock(LockType::Update),
            )
            .await?;
        let mut archived = Vec::with_capacity(rows.len());
        for row in rows {
            let session_id: String = row.try_get("", "session_id")?;
            let mut snapshot: Value = row.try_get("", "snapshot")?;
            if let Some(session) = snapshot.get_mut("session").and_then(Value::as_object_mut) {
                session.insert("archiveState".into(), json!("archived"));
            } else {
                return Err(Error::Invalid("session snapshot is missing session"));
            }
            tx.execute(
                Query::update()
                    .table(sessions::Entity)
                    .value(sessions::Column::Snapshot, snapshot)
                    .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(sessions::Column::SessionId).eq(&session_id)),
            )
            .await?;
            tx.execute(
                Query::update()
                    .table(admissions::Entity)
                    .value(admissions::Column::Status, "released")
                    .and_where(Expr::col(admissions::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(admissions::Column::SessionId).eq(&session_id))
                    .and_where(Expr::col(admissions::Column::Status).ne("released")),
            )
            .await?;
            archived.push(session_id);
        }
        let stale = tx
            .execute(
                Query::update()
                    .table(admissions::Entity)
                    .value(admissions::Column::Status, "released")
                    .and_where(Expr::col(admissions::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(admissions::Column::Status).eq("reserved"))
                    .and_where(Expr::col(admissions::Column::SessionId).is_null()),
            )
            .await?
            .rows_affected();
        tx.commit().await?;
        Ok(json!({"archivedSessionIds": archived, "releasedReservations": stale}))
    }

    /// True when this generation was already released (including force-archive).
    pub(crate) async fn admission_generation_released(
        &self,
        db: &impl ConnectionTrait,
        registration: i64,
        generation: &str,
    ) -> Result<bool> {
        Ok(db
            .query_one(
                Query::select()
                    .expr(Expr::val(1))
                    .from(admissions::Entity)
                    .and_where(Expr::col(admissions::Column::RegistrationId).eq(registration))
                    .and_where(Expr::col(admissions::Column::Id).eq(generation))
                    .and_where(Expr::col(admissions::Column::Status).eq("released")),
            )
            .await?
            .is_some())
    }
}
