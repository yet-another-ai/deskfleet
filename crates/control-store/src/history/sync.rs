use std::collections::{BTreeMap, BTreeSet};

use crate::entities::{cp_commands as commands, cp_events as events, cp_sessions as sessions};
use crate::push::{SessionTaskNotification, credential_request_id, extract_session_notifications};
use crate::{ControlStore, Error, MachineAuth, Result, now_ms, one_query, resource_id};
use sea_orm::{
    ConnectionTrait, EntityTrait, Set, TransactionTrait,
    sea_query::{
        Alias, BinOper, Cond, Expr, ExprTrait, Func, IntoIden, JoinType, OnConflict, Query,
        TableRef, extension::postgres::PgExpr,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{command_storage, lifecycle, work};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryUpload {
    pub session_id: String,
    base_seq: Option<String>,
    snapshot: Option<Value>,
    snapshot_seq: Option<String>,
    receipt_revision: Option<String>,
    #[serde(default)]
    more_commands: bool,
    events: Vec<Value>,
    #[serde(default)]
    commands: Vec<Value>,
}

fn sequence(value: &Value) -> Result<i64> {
    value
        .as_str()
        .and_then(|s| s.parse().ok())
        .filter(|n| *n >= 0)
        .ok_or(Error::Invalid("invalid history sequence"))
}

impl ControlStore {
    pub async fn sync_history(
        &self,
        machine_id: &str,
        session_id: &str,
        snapshot: Value,
        events: Vec<Value>,
        commands: Vec<Value>,
    ) -> Result<String> {
        self.sync_history_batch(
            machine_id,
            session_id,
            Some(snapshot),
            None,
            events,
            commands,
        )
        .await
    }

    /// A snapshot is sent once per captured state. Subsequent bounded pages name
    /// that snapshot's watermark; a missing or older stored snapshot cannot ACK them.
    pub async fn sync_history_batch(
        &self,
        machine_id: &str,
        session_id: &str,
        snapshot: Option<Value>,
        snapshot_seq: Option<String>,
        events: Vec<Value>,
        commands: Vec<Value>,
    ) -> Result<String> {
        let (watermark, _) = self
            .sync_history_batch_with_notifications(
                machine_id,
                session_id,
                snapshot,
                snapshot_seq,
                events,
                commands,
            )
            .await?;
        Ok(watermark)
    }

    pub async fn sync_history_batch_with_notifications(
        &self,
        machine_id: &str,
        session_id: &str,
        snapshot: Option<Value>,
        snapshot_seq: Option<String>,
        events: Vec<Value>,
        commands: Vec<Value>,
    ) -> Result<(String, Vec<SessionTaskNotification>)> {
        let (watermark, notifications, _) = self
            .ingest_history(
                machine_id,
                None,
                HistoryUpload {
                    session_id: session_id.to_owned(),
                    receipt_revision: None,
                    more_commands: false,
                    base_seq: None,
                    snapshot,
                    snapshot_seq,
                    events,
                    commands,
                },
            )
            .await?;
        Ok((watermark, notifications))
    }

    /// Returns `(lastEventSeq, pushNotifications, invalidateViewers)`.
    /// `invalidateViewers` is true when a snapshot may have changed or when
    /// contiguous events catch a leading snapshot. Mid-backfill event pages
    /// advance durable storage without a live socket hint.
    pub async fn sync_machine_history(
        &self,
        auth: &MachineAuth,
        upload: HistoryUpload,
    ) -> Result<(String, Vec<SessionTaskNotification>, bool)> {
        self.ingest_history(&auth.machine.id, Some(&auth.token_hash), upload)
            .await
    }

    async fn ingest_history(
        &self,
        machine_id: &str,
        token_hash: Option<&str>,
        upload: HistoryUpload,
    ) -> Result<(String, Vec<SessionTaskNotification>, bool)> {
        let HistoryUpload {
            session_id,
            base_seq,
            snapshot,
            snapshot_seq,
            receipt_revision,
            more_commands,
            events,
            commands,
        } = upload;
        let session_id = session_id.as_str();
        let revision = receipt_revision
            .map(|s| {
                s.parse::<i64>()
                    .ok()
                    .filter(|n| *n >= -1)
                    .ok_or(Error::Invalid("invalid command receipt revision"))
            })
            .transpose()?;
        if more_commands && (revision.is_none() || commands.is_empty()) {
            return Err(Error::Invalid("invalid command receipt page"));
        }
        resource_id(session_id)?;
        if base_seq.is_some() && snapshot_seq.is_some() {
            return Err(Error::Invalid("invalid history metadata patch"));
        }
        let bound = if let Some(snapshot) = &snapshot {
            if snapshot.pointer("/session/id").and_then(Value::as_str) != Some(session_id) {
                return Err(Error::Invalid("snapshot session does not match target"));
            }
            sequence(&snapshot["session"]["lastEventSeq"])?
        } else {
            sequence(&snapshot_seq.map(Value::String).unwrap_or(Value::Null))?
        };
        let base = base_seq
            .map(|value| sequence(&Value::String(value)))
            .transpose()?;
        if let Some(base) = base
            && (base == 0
                || base > bound
                || !snapshot.as_ref().is_some_and(|value| {
                    value.as_object().is_some_and(|map| map.len() == 3)
                        && value["runs"].is_array()
                        && value["turns"].is_array()
                }))
        {
            return Err(Error::Invalid("invalid history metadata patch"));
        }
        if events.len() > 1000 || commands.len() > 1000 {
            return Err(Error::Invalid("history batch exceeds 1000 records"));
        }
        let mut event_sequences = Vec::with_capacity(events.len());
        for event in &events {
            if event["sessionId"].as_str() != Some(session_id) {
                return Err(Error::Invalid("event session does not match target"));
            }
            let seq = sequence(&event["seq"])?;
            if seq == 0 || seq > bound {
                return Err(Error::Invalid("event exceeds snapshot watermark"));
            }
            event_sequences.push(seq);
        }
        let machine = resource_id(machine_id)?;
        let tx = self.db.begin().await?;
        lifecycle::require_inventory(&tx, machine, session_id, token_hash).await?;
        if let Some(snapshot) = &snapshot
            && base.is_none()
        {
            sessions::Entity::insert(sessions::ActiveModel {
                registration_id: Set(machine),
                session_id: Set(session_id.to_owned()),
                snapshot: Set(snapshot.clone()),
                snapshot_seq: Set(bound),
                observed_at: Set(now_ms()),
                ..Default::default()
            })
            .on_conflict(
                OnConflict::columns([
                    sessions::Column::RegistrationId,
                    sessions::Column::SessionId,
                ])
                .do_nothing()
                .to_owned(),
            )
            .exec_without_returning(&tx)
            .await?;
        }
        let row = one_query(
            &tx,
            Query::select()
                .columns([
                    sessions::Column::EventSeq,
                    sessions::Column::SnapshotSeq,
                    sessions::Column::ReceiptCapture,
                ])
                .from(sessions::Entity)
                .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
                .and_where(Expr::col(sessions::Column::SessionId).eq(session_id))
                .and_where(Expr::col(sessions::Column::DeletedAt).is_null())
                .lock_exclusive(),
        )
        .await
        .map_err(|error| match error {
            Error::NotFound if base.is_some() || snapshot.is_none() => Error::HistoryBaseMissing,
            other => other,
        })?;
        let previous_watermark = row.try_get::<i64>("", "event_seq")?;
        let current_snapshot_seq = row.try_get::<i64>("", "snapshot_seq")?;
        // The committed snapshot can lead the contiguous journal. A patch
        // must have its base on disk and can never create a Session.
        if base.is_some_and(|seq| seq > current_snapshot_seq)
            || (snapshot.is_none() && current_snapshot_seq < bound)
        {
            return Err(Error::HistoryBaseMissing);
        }
        let mut accepted_snapshot = snapshot.filter(|_| bound >= current_snapshot_seq);
        // Sidebar and notification summaries come from snapshots. Event pages
        // stay quiet mid-backfill; closing a contiguous gap wakes viewers once.
        let gap_before = previous_watermark < current_snapshot_seq;
        let accepted = accepted_snapshot.is_some();
        if let Some(snapshot) = &mut accepted_snapshot
            && let Some(generation) = snapshot["session"]["admissionGeneration"]
                .as_str()
                .map(str::to_owned)
        {
            let mut archived = snapshot["session"]["archiveState"].as_str() == Some("archived");
            // A force-archived generation stays archived until restore reserves a
            // new admission. Reconnect must not revive occupancy via an active upload.
            if !archived
                && self
                    .admission_generation_released(&tx, machine, &generation)
                    .await?
            {
                if let Some(session) = snapshot.get_mut("session").and_then(Value::as_object_mut) {
                    session.insert("archiveState".into(), json!("archived"));
                }
                archived = true;
            }
            self.sync_session_admission(&tx, machine, session_id, &generation, archived)
                .await?;
        }
        let mut previous = Vec::new();
        if !events.is_empty() {
            // Look up by sequence so unencoded event strings never enter JSONB.
            for row in tx
                .query_all(
                    Query::select()
                        .column((events::Entity, events::Column::Seq))
                        .expr_as(
                            Func::coalesce([
                                Expr::col((events::Entity, events::Column::RecordOriginal)),
                                Expr::col((events::Entity, events::Column::Record)).cast_as("text"),
                            ]),
                            Alias::new("record"),
                        )
                        .from(events::Entity)
                        .join(
                            JoinType::InnerJoin,
                            TableRef::FunctionCall(
                                Func::cust("jsonb_array_elements_text")
                                    .arg(Expr::val(json!(event_sequences)).cast_as("jsonb")),
                                "incoming".into_iden(),
                            ),
                            Expr::col((events::Entity, events::Column::Seq))
                                .eq(Expr::col(Alias::new("incoming")).cast_as("bigint")),
                        )
                        .and_where(
                            Expr::col((events::Entity, events::Column::RegistrationId)).eq(machine),
                        )
                        .and_where(
                            Expr::col((events::Entity, events::Column::SessionId)).eq(session_id),
                        ),
                )
                .await?
            {
                previous.push((row.try_get("", "seq")?, row.try_get("", "record")?));
            }
        }
        let (watermark, insertions) = work::prepare(
            previous,
            event_sequences,
            events,
            previous_watermark,
            token_hash.is_some(),
        )
        .await?;
        let terminal_seq = crate::search::terminal_sequence(&insertions);
        // The session lock above serializes overlapping syncs. Only consult prior
        // events for request IDs present in this page's newly inserted questions.
        let candidates: BTreeSet<_> = insertions
            .iter()
            .filter_map(credential_request_id)
            .collect();
        let mut seen = BTreeSet::new();
        if !candidates.is_empty() {
            let record = Expr::col(events::Column::Record);
            let payload = record.clone().get_json_field("payload");
            let request_id = payload
                .clone()
                .get_json_field("request")
                .get_json_field("_meta")
                .get_json_field("deskfleet")
                .get_json_field("credentialRequest")
                .cast_json_field("requestId");
            let query = Query::select()
                .distinct()
                .expr_as(request_id.clone(), Alias::new("request_id"))
                .from(events::Entity)
                .and_where(Expr::col(events::Column::RegistrationId).eq(machine))
                .and_where(Expr::col(events::Column::SessionId).eq(session_id))
                .and_where(record.cast_json_field("kind").eq("elicitation"))
                .and_where(payload.cast_json_field("state").eq("pending"))
                .and_where(request_id.is_in(candidates))
                .to_owned();
            for row in tx.query_all(&query).await? {
                seen.insert(row.try_get("", "request_id")?);
            }
        }
        let notifications = if !insertions.iter().any(|event| {
            matches!(
                (event["kind"].as_str(), event["payload"]["state"].as_str()),
                (Some("turn"), Some("completed"))
                    | (Some("permission" | "elicitation"), Some("pending"))
            )
        }) {
            Vec::new()
        } else if let Some(full) = &accepted_snapshot
            && base.is_none()
        {
            extract_session_notifications(session_id, full, &insertions, seen)
        } else {
            let context =
                notification_context(&tx, machine, session_id, accepted_snapshot.as_ref()).await?;
            extract_session_notifications(session_id, &context, &insertions, seen)
        };
        if !insertions.is_empty() {
            let stored = work::encode(insertions).await?;
            let event = Expr::col(Alias::new("event"));
            let records = Query::select()
                .expr(Expr::val(machine))
                .expr(Expr::val(session_id))
                .expr(
                    event
                        .clone()
                        .get_json_field(Expr::Constant("record".into()))
                        .cast_json_field(Expr::Constant("seq".into()))
                        .cast_as("bigint"),
                )
                .expr(
                    event
                        .clone()
                        .get_json_field(Expr::Constant("record".into())),
                )
                .expr(event.cast_json_field(Expr::Constant("original".into())))
                .from_function(
                    Func::cust("jsonb_array_elements")
                        .arg(Expr::val(Value::Array(stored)).cast_as("jsonb")),
                    Alias::new("event"),
                )
                .to_owned();
            tx.execute(
                Query::insert()
                    .into_table(events::Entity)
                    .columns([
                        events::Column::RegistrationId,
                        events::Column::SessionId,
                        events::Column::Seq,
                        events::Column::Record,
                        events::Column::RecordOriginal,
                    ])
                    .select_from(records)
                    .expect("event projection matches insert columns"),
            )
            .await?;
        }
        // Two captures may have the same event bound. A delayed page from
        // an older capture cannot overwrite even a partially replayed result.
        let latest = row.try_get::<Option<i64>>("", "receipt_capture")?;
        let current_receipts = bound >= current_snapshot_seq && revision >= latest;
        if current_receipts && !commands.is_empty() {
            let mut unique = BTreeMap::new();
            for mut command in commands {
                command_storage::compact(&mut command);
                let id = command["id"]
                    .as_str()
                    .ok_or(Error::Invalid("command id missing"))?;
                resource_id(id)?;
                if command["sessionId"]
                    .as_str()
                    .is_some_and(|id| id != session_id)
                {
                    return Err(Error::Invalid("command session does not match target"));
                }
                unique.insert(id.to_owned(), command);
            }
            let record = Expr::col(Alias::new("record"));
            let records = Query::select()
                .expr(Expr::val(machine))
                .expr(record.clone().cast_json_field(Expr::Constant("id".into())))
                .expr(record)
                .from_function(
                    Func::cust("jsonb_array_elements").arg(
                        Expr::val(Value::Array(unique.into_values().collect())).cast_as("jsonb"),
                    ),
                    Alias::new("record"),
                )
                .to_owned();
            tx.execute(
                Query::insert()
                    .into_table(commands::Entity)
                    .columns([
                        commands::Column::RegistrationId,
                        commands::Column::CommandId,
                        commands::Column::Record,
                    ])
                    .select_from(records)
                    .expect("command projection matches insert columns")
                    .on_conflict(
                        OnConflict::columns([
                            commands::Column::RegistrationId,
                            commands::Column::CommandId,
                        ])
                        .update_column(commands::Column::Record)
                        .action_and_where(
                            Expr::col((commands::Entity, commands::Column::Record)).binary(
                                BinOper::Custom("IS DISTINCT FROM"),
                                Expr::col((Alias::new("excluded"), commands::Column::Record)),
                            ),
                        )
                        .to_owned(),
                    ),
            )
            .await?;
        }
        // Only an accepted snapshot or newly contiguous events can affect
        // search. Receipt-only pages and duplicate retries leave it alone.
        if accepted_snapshot.is_some() || watermark != previous_watermark {
            crate::search::project_history(
                &tx,
                machine,
                session_id,
                accepted_snapshot.as_ref(),
                watermark,
                terminal_seq,
            )
            .await?;
        }
        if let Some(snapshot) = accepted_snapshot {
            // PostgreSQL JSONB concatenation replaces just the top-level keys
            // of this typed patch, retaining the content already on disk.
            let next = if base.is_some() {
                Expr::col(sessions::Column::Snapshot)
                    .binary(BinOper::Custom("||"), Expr::val(snapshot).cast_as("jsonb"))
            } else {
                Expr::val(snapshot)
            };
            tx.execute(
                Query::update()
                    .table(sessions::Entity)
                    .value(sessions::Column::Snapshot, next.clone())
                    .value(sessions::Column::SnapshotSeq, bound)
                    .value(sessions::Column::EventSeq, watermark)
                    .value(sessions::Column::ObservedAt, now_ms())
                    .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(sessions::Column::SessionId).eq(session_id))
                    .cond_where(
                        Cond::any()
                            .add(
                                Expr::col(sessions::Column::Snapshot)
                                    .binary(BinOper::Custom("IS DISTINCT FROM"), next),
                            )
                            .add(Expr::col(sessions::Column::EventSeq).ne(watermark)),
                    ),
            )
            .await?;
        } else if watermark != previous_watermark {
            tx.execute(
                Query::update()
                    .table(sessions::Entity)
                    .value(sessions::Column::EventSeq, watermark)
                    .value(sessions::Column::ObservedAt, now_ms())
                    .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(sessions::Column::SessionId).eq(session_id))
                    .and_where(Expr::col(sessions::Column::EventSeq).ne(watermark)),
            )
            .await?;
        }
        // Only the last receipt page can commit this cursor. It is independent
        // of both the snapshot watermark and the contiguous event ACK.
        if let Some(revision) = revision
            && current_receipts
        {
            let mut update = Query::update();
            update
                .table(sessions::Entity)
                .value(sessions::Column::ReceiptCapture, revision)
                .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
                .and_where(Expr::col(sessions::Column::SessionId).eq(session_id))
                .cond_where(
                    Cond::any()
                        .add(Expr::col(sessions::Column::ReceiptRevision).is_null())
                        .add(Expr::col(sessions::Column::ReceiptRevision).lt(revision)),
                );
            if !more_commands {
                update.value(sessions::Column::ReceiptRevision, revision);
            }
            tx.execute(&update).await?;
        }
        lifecycle::confirm_registration(&tx, machine, token_hash).await?;
        tx.commit().await?;
        let invalidate_viewers = accepted || (gap_before && watermark >= current_snapshot_seq);
        Ok((watermark.to_string(), notifications, invalidate_viewers))
    }
}

/// A continuation or metadata patch needs recipient identities from disk,
/// but a task notification must never hydrate previous inputs or tool output.
async fn notification_context(
    db: &impl ConnectionTrait,
    machine: i64,
    session_id: &str,
    latest: Option<&Value>,
) -> Result<Value> {
    let field = sessions::Column::Snapshot;
    let actors = |path: &'static str| {
        Func::cust("jsonb_path_query_array")
            .arg(Expr::col(field))
            .arg(Expr::val(path).cast_as("jsonpath"))
    };
    let row = one_query(
        db,
        Query::select()
            .expr_as(
                Expr::col(field).get_json_field("session"),
                Alias::new("session"),
            )
            .expr_as(actors("$.inputs[*].author"), Alias::new("inputs"))
            .expr_as(actors("$.permissions[*].actor"), Alias::new("permissions"))
            .expr_as(
                actors("$.elicitations[*].actor"),
                Alias::new("elicitations"),
            )
            .from(sessions::Entity)
            .and_where(Expr::col(sessions::Column::RegistrationId).eq(machine))
            .and_where(Expr::col(sessions::Column::SessionId).eq(session_id))
            .and_where(Expr::col(sessions::Column::DeletedAt).is_null()),
    )
    .await?;
    let session = match latest {
        Some(snapshot) => snapshot["session"].clone(),
        None => row.try_get::<Value>("", "session")?,
    };
    let mut context = json!({ "session": session });
    for (column, key) in [
        ("inputs", "author"),
        ("permissions", "actor"),
        ("elicitations", "actor"),
    ] {
        let mut sources = row.try_get::<Value>("", column)?;
        for source in sources.as_array_mut().into_iter().flatten() {
            *source = json!({ (key): source.take() });
        }
        context[column] = sources;
    }
    Ok(context)
}
