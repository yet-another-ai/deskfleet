use std::collections::{HashMap, HashSet};

use crate::entities::{
    cp_events as events, cp_search_documents as documents, cp_search_entries as entries,
    cp_search_progress as progress, cp_sessions as sessions,
};
use sea_orm::{
    ConnectionTrait, EntityTrait, Set,
    sea_query::{
        Alias, BinOper, Expr, ExprTrait, Func, JoinType, OnConflict, Order, Query,
        extension::postgres::PgExpr,
    },
};
use serde_json::Value;

use super::{BLOCK_CHARS, OVERLAP_CHARS, blocks, document, write_documents};
use crate::{Result, one_query};

const PAGE_SIZE: i64 = 200;

fn terminal(state: Option<&str>) -> bool {
    matches!(
        state,
        Some("completed" | "cancelled" | "interrupted" | "failed")
    )
}

pub(crate) fn terminal_sequence(events: &[Value]) -> i64 {
    events
        .iter()
        .filter(|event| event["kind"] == "turn" && terminal(event["payload"]["state"].as_str()))
        .filter_map(|event| event["seq"].as_str()?.parse::<i64>().ok())
        .max()
        .unwrap_or(0)
}

/// The owning history transaction already locks the Session. Only a terminal
/// event inside its contiguous watermark, or a fully received idle snapshot,
/// makes assistant text searchable. Streaming batches never read old bodies.
pub(crate) async fn project_history(
    db: &impl ConnectionTrait,
    machine: i64,
    session: &str,
    snapshot: Option<&Value>,
    watermark: i64,
    terminal_seq: i64,
) -> Result<()> {
    progress::Entity::insert(progress::ActiveModel {
        registration_id: Set(machine),
        session_id: Set(session.to_owned()),
        ..Default::default()
    })
    .on_conflict(OnConflict::new().do_nothing().to_owned())
    .exec_without_returning(db)
    .await?;
    if let Some(snapshot) = snapshot {
        if let Some(title) = snapshot.pointer("/session/title").and_then(Value::as_str) {
            write_documents(
                db,
                vec![document(machine, "chat", session, "$title", 0, 0, title)],
            )
            .await?;
        }
        let idle = snapshot["turns"].as_array().is_none_or(|turns| {
            turns.iter().rev().all(|turn| {
                !matches!(
                    turn["state"].as_str(),
                    Some("starting" | "running" | "cancelling")
                )
            })
        });
        let idle_seq = if idle {
            snapshot
                .pointer("/session/lastEventSeq")
                .and_then(Value::as_str)
                .and_then(|value| value.parse::<i64>().ok())
                .unwrap_or(0)
        } else {
            0
        };
        db.execute(
            Query::update()
                .table(progress::Entity)
                .value(progress::Column::SnapshotIdleSeq, idle_seq)
                .and_where(Expr::col(progress::Column::RegistrationId).eq(machine))
                .and_where(Expr::col(progress::Column::SessionId).eq(session))
                .and_where(Expr::col(progress::Column::SnapshotIdleSeq).lt(idle_seq)),
        )
        .await?;
    }
    let row = one_query(
        db,
        Query::select()
            .columns([
                progress::Column::IndexedSeq,
                progress::Column::StableSeq,
                progress::Column::SnapshotIdleSeq,
                progress::Column::PreviousKey,
                progress::Column::PreviousTurn,
            ])
            .from(progress::Entity)
            .and_where(Expr::col(progress::Column::RegistrationId).eq(machine))
            .and_where(Expr::col(progress::Column::SessionId).eq(session)),
    )
    .await?;
    let mut cursor: i64 = row.try_get("", "indexed_seq")?;
    let idle_seq: i64 = row.try_get("", "snapshot_idle_seq")?;
    let stable = std::cmp::max(
        std::cmp::max(row.try_get::<i64>("", "stable_seq")?, terminal_seq),
        if idle_seq <= watermark { idle_seq } else { 0 },
    );
    if stable <= cursor {
        return Ok(());
    }
    let mut previous: Option<String> = row.try_get("", "previous_key")?;
    let mut previous_turn: Option<String> = row.try_get("", "previous_turn")?;
    while cursor < stable {
        let rows = db
            .query_all(
                Query::select()
                    .columns([events::Column::Seq, events::Column::Record])
                    .from(events::Entity)
                    .and_where(Expr::col(events::Column::RegistrationId).eq(machine))
                    .and_where(Expr::col(events::Column::SessionId).eq(session))
                    .and_where(Expr::col(events::Column::Seq).gt(cursor))
                    .and_where(Expr::col(events::Column::Seq).lte(stable))
                    .order_by(events::Column::Seq, Order::Asc)
                    .limit(PAGE_SIZE as u64),
            )
            .await?;
        if rows.is_empty() {
            break;
        }
        let mut events = Vec::with_capacity(rows.len());
        let mut keys = HashSet::new();
        keys.extend(previous.iter().cloned());
        for row in rows {
            cursor = row.try_get("", "seq")?;
            if let Some(event) =
                ProjectionEvent::parse(&row.try_get::<Value>("", "record")?, cursor)
            {
                if let Some(key) = event.key() {
                    keys.insert(key.to_owned());
                }
                events.push(event);
            }
        }
        let mut page = Projector {
            machine,
            session,
            entries: HashMap::new(),
            previous,
            previous_turn,
            documents: Vec::new(),
        };
        if !keys.is_empty() {
            for row in db
                .query_all(
                    Query::select()
                        .columns([
                            entries::Column::EntryKey,
                            entries::Column::EntryId,
                            entries::Column::Tail,
                            entries::Column::NextBlock,
                        ])
                        .from(entries::Entity)
                        .and_where(Expr::col(entries::Column::RegistrationId).eq(machine))
                        .and_where(Expr::col(entries::Column::SessionId).eq(session))
                        .and_where(Expr::col(entries::Column::EntryKey).is_in(keys)),
                )
                .await?
            {
                page.entries.insert(
                    row.try_get("", "entry_key")?,
                    Entry {
                        id: row.try_get("", "entry_id")?,
                        tail: row.try_get("", "tail")?,
                        next_block: row.try_get("", "next_block")?,
                        dirty: false,
                    },
                );
            }
        }
        for event in events {
            page.apply(event);
        }
        page.flush(db).await?;
        previous = page.previous;
        previous_turn = page.previous_turn;
    }
    db.execute(
        Query::update()
            .table(progress::Entity)
            .value(progress::Column::IndexedSeq, cursor)
            .value(progress::Column::StableSeq, stable)
            .value(progress::Column::PreviousKey, previous)
            .value(progress::Column::PreviousTurn, previous_turn)
            .and_where(Expr::col(progress::Column::RegistrationId).eq(machine))
            .and_where(Expr::col(progress::Column::SessionId).eq(session)),
    )
    .await?;
    Ok(())
}

struct Entry {
    id: String,
    tail: String,
    next_block: i64,
    dirty: bool,
}

enum ProjectionEvent {
    Reset,
    Marker(String),
    Input {
        key: String,
        text: String,
    },
    Message {
        key: String,
        anonymous: bool,
        id: String,
        turn: Option<String>,
        text: Option<String>,
    },
}

impl ProjectionEvent {
    // An anonymous message can also continue a prior key. That key is either
    // the page's incoming previous key or another event's key on this page.
    fn key(&self) -> Option<&str> {
        match self {
            Self::Reset => None,
            Self::Marker(key) | Self::Input { key, .. } | Self::Message { key, .. } => Some(key),
        }
    }

    fn parse(event: &Value, seq: i64) -> Option<Self> {
        let payload = &event["payload"];
        match event["kind"].as_str()? {
            "input" => {
                let key = format!("input-{}", payload["id"].as_str()?);
                match payload["state"].as_str()? {
                    "dispatching" => Some(Self::Marker(key)),
                    "delivered" => Some(Self::Input {
                        key,
                        text: text_content(&payload["content"]),
                    }),
                    _ => None,
                }
            }
            "turn" if terminal(payload["state"].as_str()) => Some(Self::Reset),
            "elicitation" => Some(Self::Marker(format!(
                "elicitation-{}",
                payload["id"].as_str()?
            ))),
            "permission" => Some(Self::Marker(format!(
                "tool-{}:{}",
                payload["runGeneration"],
                payload.pointer("/request/toolCall/toolCallId")?.as_str()?
            ))),
            "acp" => Self::update(event, seq),
            _ => None,
        }
    }

    fn update(event: &Value, seq: i64) -> Option<Self> {
        let update = &event["payload"]["update"];
        let generation = event["runGeneration"].as_i64().unwrap_or(0);
        match update["sessionUpdate"].as_str()? {
            "agent_message_chunk" | "agent_thought_chunk" => {
                let content = &update["content"];
                let kind = content["type"].as_str()?;
                let thought = update["sessionUpdate"] == "agent_thought_chunk";
                let role = if thought { "thought" } else { "assistant" };
                let explicit = update["messageId"]
                    .as_str()
                    .or_else(|| {
                        update
                            .pointer("/_meta/deskfleet/messageId")
                            .and_then(Value::as_str)
                    })
                    .filter(|id| !id.is_empty());
                if thought && explicit.is_none() {
                    return Some(Self::Reset);
                }
                let key = explicit
                    .map(|id| format!("named:{generation}:{role}:{id}"))
                    .unwrap_or_else(|| format!("{role}-{seq}"));
                let text = (!thought).then(|| {
                    if kind == "text" {
                        content["text"].as_str().unwrap_or("")
                    } else {
                        "\n"
                    }
                    .to_owned()
                });
                Some(Self::Message {
                    key,
                    anonymous: explicit.is_none(),
                    id: format!("message-{seq}"),
                    turn: event["turnId"].as_str().map(str::to_owned),
                    text,
                })
            }
            "tool_call" | "tool_call_update" => Some(Self::Marker(format!(
                "tool-{generation}:{}",
                update["toolCallId"].as_str()?
            ))),
            "plan" if update["entries"].is_array() => Some(Self::Marker(format!(
                "plan-{}",
                event["turnId"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("run-{generation}"))
            ))),
            _ => None,
        }
    }
}

struct Projector<'a> {
    machine: i64,
    session: &'a str,
    entries: HashMap<String, Entry>,
    previous: Option<String>,
    previous_turn: Option<String>,
    documents: Vec<documents::ActiveModel>,
}

impl Projector<'_> {
    fn entry(&mut self, key: &str, id: &str) -> bool {
        if let std::collections::hash_map::Entry::Vacant(entry) = self.entries.entry(key.to_owned())
        {
            entry.insert(Entry {
                id: id.to_owned(),
                tail: String::new(),
                next_block: 0,
                dirty: true,
            });
            return true;
        }
        false
    }

    fn marker(&mut self, key: &str) {
        if self.entry(key, key) {
            self.previous = None;
            self.previous_turn = None;
        }
    }

    fn append(&mut self, key: &str, text: &str) {
        let entry = self.entries.get_mut(key).expect("entry was loaded");
        let chars: Vec<_> = entry.tail.chars().chain(text.chars()).collect();
        let mut start = 0;
        while chars.len() - start >= BLOCK_CHARS {
            let end = start + BLOCK_CHARS;
            let content: String = chars[start..end].iter().collect();
            self.documents.push(document(
                self.machine,
                "chat",
                self.session,
                &entry.id,
                entry.next_block,
                1,
                &content,
            ));
            entry.next_block += 1;
            start = end - OVERLAP_CHARS;
        }
        entry.tail = chars[start..].iter().collect();
        entry.dirty = true;
    }

    fn apply(&mut self, event: ProjectionEvent) {
        match event {
            ProjectionEvent::Reset => {
                self.previous = None;
                self.previous_turn = None;
            }
            ProjectionEvent::Marker(key) => self.marker(&key),
            ProjectionEvent::Input { key, text } => {
                self.marker(&key);
                let entry = self.entries.get_mut(&key).expect("input marker was loaded");
                if entry.next_block == 0 {
                    let chunks = blocks(&text);
                    entry.next_block = chunks.len() as i64;
                    entry.dirty = true;
                    for (block, content) in chunks.into_iter().enumerate() {
                        self.documents.push(document(
                            self.machine,
                            "chat",
                            self.session,
                            &key,
                            block as i64,
                            1,
                            &content,
                        ));
                    }
                }
            }
            ProjectionEvent::Message {
                mut key,
                anonymous,
                id,
                turn,
                text,
            } => {
                if anonymous
                    && self.previous_turn == turn
                    && let Some(previous) = &self.previous
                {
                    key = previous.clone();
                }
                if self.entry(&key, &id) {
                    self.previous = text.is_some().then(|| key.clone());
                    self.previous_turn = turn;
                }
                if let Some(text) = text {
                    self.append(&key, &text);
                }
            }
        }
    }

    async fn flush(&mut self, db: &impl ConnectionTrait) -> Result<()> {
        let mut changed = Vec::new();
        for (key, entry) in self.entries.drain() {
            if !entry.dirty {
                continue;
            }
            if !entry.tail.is_empty() {
                self.documents.push(document(
                    self.machine,
                    "chat",
                    self.session,
                    &entry.id,
                    entry.next_block,
                    1,
                    &entry.tail,
                ));
            }
            changed.push(entries::ActiveModel {
                registration_id: Set(self.machine),
                session_id: Set(self.session.to_owned()),
                entry_key: Set(key),
                entry_id: Set(entry.id),
                tail: Set(entry.tail),
                next_block: Set(entry.next_block),
            });
        }
        write_documents(db, std::mem::take(&mut self.documents)).await?;
        if !changed.is_empty() {
            entries::Entity::insert_many(changed)
                .on_conflict(
                    OnConflict::columns([
                        entries::Column::RegistrationId,
                        entries::Column::SessionId,
                        entries::Column::EntryKey,
                    ])
                    .update_columns([entries::Column::Tail, entries::Column::NextBlock])
                    .to_owned(),
                )
                .exec_without_returning(db)
                .await?;
        }
        Ok(())
    }
}

fn text_content(content: &Value) -> String {
    content
        .as_array()
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|block| {
                    (block["type"] == "text")
                        .then(|| block["text"].as_str())
                        .flatten()
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

/// One migration pass, paged by the existing Session and event primary keys.
/// No query-time backfill and no complete transcript materialization.
pub(crate) async fn backfill(db: &impl ConnectionTrait) -> Result<()> {
    let mut machine = 0_i64;
    let mut session = String::new();
    loop {
        let rows = db
            .query_all(
                Query::select()
                    .columns([
                        sessions::Column::RegistrationId,
                        sessions::Column::SessionId,
                        sessions::Column::Snapshot,
                        sessions::Column::EventSeq,
                    ])
                    .from(sessions::Entity)
                    .and_where(
                        Expr::tuple([
                            Expr::col(sessions::Column::RegistrationId),
                            Expr::col(sessions::Column::SessionId),
                        ])
                        .gt(Expr::tuple([
                            Expr::val(machine),
                            Expr::val(session.as_str()),
                        ])),
                    )
                    .order_by(sessions::Column::RegistrationId, Order::Asc)
                    .order_by(sessions::Column::SessionId, Order::Asc)
                    .limit(100)
                    .lock_exclusive(),
            )
            .await?;
        if rows.is_empty() {
            break;
        }
        let keys = rows
            .iter()
            .map(|row| {
                Ok((
                    row.try_get::<i64>("", "registration_id")?,
                    row.try_get::<String>("", "session_id")?,
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut terminals = HashMap::new();
        for row in db
            .query_all(
                Query::select()
                    .columns([
                        (events::Entity, events::Column::RegistrationId),
                        (events::Entity, events::Column::SessionId),
                    ])
                    .expr_as(
                        Func::max(Expr::col((events::Entity, events::Column::Seq))),
                        Alias::new("seq"),
                    )
                    .from(events::Entity)
                    .join(
                        JoinType::InnerJoin,
                        sessions::Entity,
                        Expr::col((events::Entity, events::Column::RegistrationId))
                            .equals((sessions::Entity, sessions::Column::RegistrationId))
                            .and(
                                Expr::col((events::Entity, events::Column::SessionId))
                                    .equals((sessions::Entity, sessions::Column::SessionId)),
                            ),
                    )
                    .and_where(
                        Expr::tuple([
                            Expr::col((events::Entity, events::Column::RegistrationId)),
                            Expr::col((events::Entity, events::Column::SessionId)),
                        ])
                        .in_tuples(keys),
                    )
                    .and_where(
                        Expr::col((events::Entity, events::Column::Seq))
                            .lte(Expr::col((sessions::Entity, sessions::Column::EventSeq))),
                    )
                    .and_where(
                        Expr::col(events::Column::Record)
                            .cast_json_field(Expr::Constant("kind".into()))
                            .eq("turn"),
                    )
                    .and_where(
                        Expr::col(events::Column::Record)
                            .binary(
                                BinOper::Custom("#>>"),
                                Expr::Constant("{payload,state}".into()),
                            )
                            .is_in(["completed", "cancelled", "interrupted", "failed"]),
                    )
                    .group_by_columns([
                        (events::Entity, events::Column::RegistrationId),
                        (events::Entity, events::Column::SessionId),
                    ]),
            )
            .await?
        {
            terminals.insert(
                (
                    row.try_get::<i64>("", "registration_id")?,
                    row.try_get::<String>("", "session_id")?,
                ),
                row.try_get::<i64>("", "seq")?,
            );
        }
        for row in rows {
            machine = row.try_get("", "registration_id")?;
            session = row.try_get("", "session_id")?;
            let watermark = row.try_get("", "event_seq")?;
            let terminal_seq = terminals.remove(&(machine, session.clone())).unwrap_or(0);
            let snapshot: Value = row.try_get("", "snapshot")?;
            project_history(
                db,
                machine,
                &session,
                Some(&snapshot),
                watermark,
                terminal_seq,
            )
            .await?;
        }
    }
    Ok(())
}
