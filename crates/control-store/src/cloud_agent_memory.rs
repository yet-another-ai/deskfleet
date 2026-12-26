//! The Team membership owns one bounded document. An explicit forget removes
//! every revision of a topic. Only non-reversible receipt digests survive it.
use crate::{
    ControlStore, Error, Result, entities::cp_cloud_agent_memory as memory, now_ms, resource_id,
    secret_hash,
};
use sea_orm::{
    ActiveModelTrait, EntityTrait, QuerySelect, Set, TransactionTrait, sea_query::OnConflict,
};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

const MAX_NOTES: usize = 100;
const HISTORY_LIMIT: usize = 64;
const SUGGESTION_LIMIT: usize = 10;
const RECEIPT_WINDOW: usize = 128;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoteKind {
    Role,
    Preference,
    Decision,
    Lesson,
    #[default]
    Fact,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAgentNote {
    pub key: String,
    pub fact: String,
    pub kind: NoteKind,
    pub revision: u64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_session_id: Option<String>,
}

#[derive(Default, Deserialize, Serialize)]
pub struct CloudAgentMemory {
    pub notes: Vec<CloudAgentNote>,
    pub history: VecDeque<CloudAgentNote>,
    pub suggestions: Vec<CloudAgentNote>,
}

#[derive(Default, Deserialize, Serialize)]
struct Document {
    #[serde(flatten)]
    memory: CloudAgentMemory,
    // Monotonic across deletes so a stale editor cannot modify a recreated note.
    sequence: u64,
    receipts: VecDeque<(String, String)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryAction {
    Remember,
    Forget,
    Undo,
    Suggest,
    Confirm,
    Dismiss,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudAgentMemoryEdit {
    pub operation_id: String,
    pub action: MemoryAction,
    pub key: String,
    pub revision: Option<u64>,
    pub fact: Option<String>,
    pub kind: Option<NoteKind>,
}

impl CloudAgentMemoryEdit {
    /// A single message can save multiple topics. Alias spelling and retries
    /// cannot give an edit to the same topic another identity.
    pub fn operation_topic(&self) -> Result<String> {
        Ok(serde_json::to_string(&(self.action, topic(&self.key)?))?)
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryStatus {
    Saved,
    Unchanged,
    Forgotten,
    Undone,
    Suggested,
    Dismissed,
    NotFound,
    Replayed,
}

fn validate(text: &str, limit: usize, multiline: bool) -> Result<&str> {
    let text = text.trim();
    if text.is_empty()
        || text.chars().count() > limit
        || text
            .chars()
            .any(|c| c.is_control() && !(multiline && c == '\n'))
    {
        return Err(Error::Invalid("invalid Super Agent note"));
    }
    Ok(text)
}

// Normalize only known, unambiguous topics. A model must reuse the listed key
// for other corrections. Fuzzy matching must never erase a different note.
fn topic(key: &str) -> Result<String> {
    let key = validate(key, 48, false)?.to_ascii_lowercase();
    Ok(match key.replace(['-', '_', ' '], "").as_str() {
        "lang" | "language" | "replylanguage" | "responselanguage" | "preferredlanguage"
        | "回复语言" | "回答语言" | "语言偏好" | "回复语言偏好" | "応答言語" => {
            "language".into()
        }
        "replystyle" | "responsestyle" | "回复风格" | "回答风格" => "reply-style".into(),
        "agentrole" | "assistantrole" | "助手角色" => "assistant-role".into(),
        _ => key,
    })
}

// Reject common credential forms even if a tool or a manual edit bypasses the
// agent's stronger rule to never save secrets. This is a conservative backstop.
fn check_content(text: &str) -> Result<()> {
    let lower = text.to_ascii_lowercase().replace('\n', " ");
    if [
        "password",
        "passphrase",
        "api key",
        "api_key",
        "apikey",
        "api-key",
        "private key",
        "access token",
        "access_token",
        "token=",
        "token:",
        "secret=",
        "secret:",
        "bearer ",
        "密码",
        "密钥",
        "口令",
        "私钥",
        "パスワード",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
        || lower
            .split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_')))
            .any(|word| {
                word.len() >= 16
                    && ["sk-", "ghp_", "github_pat_", "df_", "xoxb-", "akia", "eyj"]
                        .iter()
                        .any(|prefix| word.starts_with(prefix))
            })
    {
        return Err(Error::Invalid("credentials cannot be saved in memory"));
    }
    Ok(())
}

fn stale() -> Error {
    Error::Conflict("memory changed, list current notes before editing")
}

impl Document {
    fn apply(
        &mut self,
        operation: &str,
        source: Option<&str>,
        edit: &CloudAgentMemoryEdit,
    ) -> Result<MemoryStatus> {
        let key = topic(&edit.key)?;
        let fact = edit
            .fact
            .as_deref()
            .map(|s| validate(s, 240, true))
            .transpose()?;
        let writes_fact = matches!(edit.action, MemoryAction::Remember | MemoryAction::Suggest);
        if writes_fact != fact.is_some()
            || !writes_fact && (edit.kind.is_some() || edit.revision.is_none())
            || edit.action == MemoryAction::Suggest && edit.revision.is_some()
        {
            return Err(Error::Invalid("invalid memory edit fields"));
        }
        if let Some(text) = fact {
            check_content(&key)?;
            check_content(text)?;
        }
        let fingerprint = secret_hash(&serde_json::to_string(&(
            edit.action,
            &key,
            fact,
            edit.kind,
            edit.revision,
        ))?);
        if let Some((_, previous)) = self.receipts.iter().find(|(id, _)| id == operation) {
            if *previous != fingerprint {
                return Err(Error::Conflict(
                    "note operation already used for another edit",
                ));
            }
            // Never repeat a success message for a version that may no longer exist.
            return Ok(MemoryStatus::Replayed);
        }

        let revision = self.sequence.checked_add(1).ok_or_else(stale)?;
        let status = self.memory.change(edit, key, fact, source, revision)?;
        self.sequence = revision;
        self.receipts.push_back((operation.to_owned(), fingerprint));
        if self.receipts.len() > RECEIPT_WINDOW {
            self.receipts.pop_front();
        }
        Ok(status)
    }
}

impl CloudAgentMemory {
    /// The history is returned only on an explicit request, never in model recall.
    pub fn previous(&self, key: &str) -> Result<Vec<&CloudAgentNote>> {
        let key = topic(key)?;
        Ok(self.history.iter().filter(|note| note.key == key).collect())
    }

    fn change(
        &mut self,
        edit: &CloudAgentMemoryEdit,
        key: String,
        fact: Option<&str>,
        source: Option<&str>,
        revision: u64,
    ) -> Result<MemoryStatus> {
        use MemoryAction::{Confirm, Dismiss, Forget, Remember, Suggest, Undo};
        let index = self.notes.iter().position(|n| n.key == key);
        let current = index.map(|i| &self.notes[i]);
        let pending = self.suggestions.iter().position(|n| n.key == key);
        let kind = edit
            .kind
            .or_else(|| current.map(|n| n.kind))
            .unwrap_or_default();
        let new_note = |text: &str| CloudAgentNote {
            key: key.clone(),
            fact: text.to_owned(),
            kind,
            revision,
            updated_at: now_ms(),
            source_session_id: source.map(str::to_owned),
        };

        let mut note = match edit.action {
            Suggest => {
                let text = fact.ok_or(Error::Invalid("missing suggestion"))?;
                if current.is_some_and(|n| n.fact == text) {
                    self.suggestions.retain(|n| n.key != key);
                    return Ok(MemoryStatus::Unchanged);
                }
                if pending.is_some_and(|i| self.suggestions[i].fact == text) {
                    return Ok(MemoryStatus::Unchanged);
                }
                self.suggestions.retain(|n| n.key != key);
                self.suggestions.insert(0, new_note(text));
                self.suggestions.truncate(SUGGESTION_LIMIT);
                return Ok(MemoryStatus::Suggested);
            }
            Confirm | Dismiss => {
                let Some(i) = pending else {
                    return Ok(MemoryStatus::NotFound);
                };
                if Some(self.suggestions[i].revision) != edit.revision {
                    return Err(stale());
                }
                if edit.action == Dismiss {
                    self.suggestions.remove(i);
                    return Ok(MemoryStatus::Dismissed);
                }
                check_content(&self.suggestions[i].key)?;
                check_content(&self.suggestions[i].fact)?;
                // Every write or removal of a live topic invalidates its suggestion.
                // A concurrent edit can never be overwritten by confirming an old draft.
                if index.is_none() && self.notes.len() >= MAX_NOTES {
                    return Err(Error::Conflict(
                        "memory full, forget a note before adding a new one",
                    ));
                }
                self.suggestions.remove(i)
            }
            Remember => {
                let text = fact.ok_or(Error::Invalid("missing fact"))?;
                if edit.revision.is_some() && current.map(|n| n.revision) != edit.revision {
                    return Err(stale());
                }
                if current.is_some_and(|n| n.fact == text && n.kind == kind) {
                    self.suggestions.retain(|n| n.key != key);
                    return Ok(MemoryStatus::Unchanged);
                }
                if current.map(|n| n.revision) != edit.revision {
                    return Err(stale());
                }
                if index.is_none() && self.notes.len() >= MAX_NOTES {
                    return Err(Error::Conflict(
                        "memory full, forget a note before adding a new one",
                    ));
                }
                new_note(text)
            }
            Forget | Undo => {
                let Some(i) = index else {
                    return Ok(MemoryStatus::NotFound);
                };
                if Some(self.notes[i].revision) != edit.revision {
                    return Err(stale());
                }
                if edit.action == Forget {
                    self.notes.remove(i);
                    self.suggestions.retain(|n| n.key != key);
                    self.history.retain(|n| n.key != key);
                    return Ok(MemoryStatus::Forgotten);
                }
                let Some(previous) = self.history.iter().position(|n| n.key == key) else {
                    return Ok(MemoryStatus::NotFound);
                };
                let old = &self.history[previous];
                check_content(&old.key)?;
                check_content(&old.fact)?;
                self.history.remove(previous).ok_or_else(stale)?
            }
        };
        self.suggestions.retain(|n| n.key != key);
        if let Some(i) = index {
            let old = self.notes.remove(i);
            if edit.action != Undo {
                self.history.push_front(old);
                self.history.truncate(HISTORY_LIMIT);
            }
        }
        note.updated_at = now_ms();
        note.revision = revision;
        self.notes.insert(0, note);
        Ok(if edit.action == Undo {
            MemoryStatus::Undone
        } else {
            MemoryStatus::Saved
        })
    }
}

impl ControlStore {
    /// The settings view and Eve share one membership-scoped document. Only
    /// settings receives the history and unconfirmed suggestions by default.
    pub async fn cloud_agent_memory(&self, team: &str, user: &str) -> Result<CloudAgentMemory> {
        let row = memory::Entity::find_by_id((resource_id(team)?, user.to_owned()))
            .one(&self.db)
            .await?;
        match row {
            Some(row) => Ok(serde_json::from_value::<Document>(row.document)?.memory),
            None => Ok(CloudAgentMemory::default()),
        }
    }

    /// Serialize simultaneous edits under a row lock, then test the expected
    /// topic revision inside that transaction across all API replicas.
    pub async fn edit_cloud_agent_note(
        &self,
        team: &str,
        user: &str,
        operation: &str,
        source: Option<&str>,
        edit: &CloudAgentMemoryEdit,
    ) -> Result<MemoryStatus> {
        let team = resource_id(team)?;
        let tx = self.db.begin().await?;
        memory::Entity::insert(memory::ActiveModel {
            team_id: Set(team),
            user_id: Set(user.to_owned()),
            document: Set(serde_json::to_value(Document::default())?),
        })
        .on_conflict(
            OnConflict::columns([memory::Column::TeamId, memory::Column::UserId])
                .do_nothing()
                .to_owned(),
        )
        .exec_without_returning(&tx)
        .await?;
        let row = memory::Entity::find_by_id((team, user.to_owned()))
            .lock_exclusive()
            .one(&tx)
            .await?
            .ok_or(Error::NotFound)?;
        let mut document: Document = serde_json::from_value(row.document)?;
        let result = document.apply(operation, source, edit)?;
        memory::ActiveModel {
            team_id: Set(team),
            user_id: Set(user.to_owned()),
            document: Set(serde_json::to_value(document)?),
        }
        .update(&tx)
        .await?;
        tx.commit().await?;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use MemoryStatus::*;
    use serde_json::{Value, json};

    fn edit(doc: &mut Document, op: &str, args: Value) -> Result<MemoryStatus> {
        let mut args = args;
        args["operationId"] = json!(op);
        doc.apply(op, Some("chat-a"), &serde_json::from_value(args)?)
    }

    fn save(key: &str, fact: &str) -> Value {
        json!({"action":"remember", "key":key, "fact":fact})
    }

    #[test]
    fn aliases_and_retries_cannot_clobber_corrections_or_recreated_notes() {
        let mut doc = Document::default();
        let first = save("  Language ", "EN");
        assert_eq!(edit(&mut doc, "a", first.clone()).unwrap(), Saved);
        let mut update = save("回复语言", "JA");
        assert!(edit(&mut doc, "b", update.clone()).is_err());
        update["revision"] = json!(1);
        assert_eq!(edit(&mut doc, "b", update.clone()).unwrap(), Saved);
        assert_eq!(edit(&mut doc, "a", first).unwrap(), Replayed);
        assert!(edit(&mut doc, "a", save("lang", "ES")).is_err());
        assert_eq!(doc.memory.notes.len(), 1);
        assert_eq!(doc.memory.notes[0].fact, "JA");
        assert_eq!(doc.memory.previous("reply-language").unwrap()[0].fact, "EN");
        let forget = json!({"action":"forget", "key":"语言偏好", "revision":2});
        assert_eq!(edit(&mut doc, "c", forget.clone()).unwrap(), Forgotten);
        assert_eq!(edit(&mut doc, "b", update).unwrap(), Replayed);
        assert_eq!(edit(&mut doc, "d", forget.clone()).unwrap(), NotFound);
        assert!(doc.memory.notes.is_empty());
        assert!(doc.memory.history.is_empty());
        assert!(doc.memory.suggestions.is_empty());
        assert!(!serde_json::to_string(&doc).unwrap().contains("language"));
        edit(&mut doc, "e", save("lang", "FR")).unwrap();
        assert!(edit(&mut doc, "f", forget).is_err());
        assert_eq!(doc.memory.notes[0].fact, "FR");
    }

    #[test]
    fn suggestions_require_confirmation_and_stale_edits_never_win() {
        let mut doc = Document::default();
        let candidate =
            json!({"action":"suggest", "key":"language", "fact":"英文","kind":"preference"});
        assert_eq!(edit(&mut doc, "s", candidate.clone()).unwrap(), Suggested);
        assert!(doc.memory.notes.is_empty());
        assert_eq!(
            doc.memory.suggestions[0].source_session_id.as_deref(),
            Some("chat-a")
        );
        let mut confirm = json!({"action":"confirm","key":"language","revision":1});
        assert_eq!(edit(&mut doc, "c", confirm.clone()).unwrap(), Saved);
        assert!(doc.memory.suggestions.is_empty());
        assert_eq!(doc.memory.notes[0].kind, NoteKind::Preference);
        let update = json!({"action":"remember", "key":"回复语言", "revision":2, "fact":"中文"});
        edit(&mut doc, "u", update.clone()).unwrap();
        edit(&mut doc, "s2", candidate).unwrap();
        assert!(edit(&mut doc, "c2", confirm.clone()).is_err());
        let undo = json!({"action":"undo","key":"language","revision":3});
        assert_eq!(edit(&mut doc, "undo", undo.clone()).unwrap(), Undone);
        assert_eq!(doc.memory.notes[0].fact, "英文");
        assert!(doc.memory.history.is_empty());
        assert!(doc.memory.suggestions.is_empty());
        confirm["revision"] = json!(4);
        assert_eq!(edit(&mut doc, "c3", confirm).unwrap(), NotFound);
        assert!(edit(&mut doc, "stale", update).is_err());
        assert!(edit(&mut doc, "stale-undo", undo).is_err());
    }

    #[test]
    fn rejection_and_forgetting_remove_pending_suggestions() {
        let mut doc = Document::default();
        let candidate = json!({"action":"suggest","key":"style","fact":"friendly"});
        edit(&mut doc, "s", candidate.clone()).unwrap();
        let dismiss = json!({"action":"dismiss","key":"style","revision":1});
        assert_eq!(edit(&mut doc, "no", dismiss).unwrap(), Dismissed);
        assert_eq!(edit(&mut doc, "s", candidate.clone()).unwrap(), Replayed);
        assert!(doc.memory.suggestions.is_empty());
        edit(&mut doc, "n", save("style", "terse")).unwrap();
        edit(&mut doc, "s2", candidate).unwrap();
        let forget = json!({"action":"forget","key":"style","revision":3});
        edit(&mut doc, "forget", forget).unwrap();
        assert!(doc.memory.suggestions.is_empty());
        assert!(doc.memory.notes.is_empty());
    }

    #[test]
    fn full_memory_still_accepts_corrections_and_deletions() {
        let mut doc = Document::default();
        for i in 0..MAX_NOTES {
            edit(&mut doc, &i.to_string(), save(&i.to_string(), "fact")).unwrap();
        }
        assert!(edit(&mut doc, "extra", save("new", "extra")).is_err());
        let fix = json!({"action":"remember","key":"0","revision":1,"fact":"修正"});
        edit(&mut doc, "correct", fix).unwrap();
        let delete = json!({"action":"forget","key":"0","revision":MAX_NOTES + 1});
        edit(&mut doc, "delete", delete).unwrap();
        edit(&mut doc, "extra", save("new", "extra")).unwrap();
        assert_eq!(doc.memory.notes.len(), MAX_NOTES);
    }

    #[test]
    fn multiline_values_accept_line_breaks_while_topics_and_control_characters_are_strict() {
        let mut doc = Document::default();
        assert!(edit(&mut doc, "bad", save("my\nrole", "reviewer")).is_err());
        assert!(edit(&mut doc, "bad", save("role", "reviewer\0")).is_err());
        let role = json!({"action":"remember","key":"assistant-role","kind":"role","fact":"Review releases.\nSummarize risk."});
        assert_eq!(edit(&mut doc, "role", role).unwrap(), Saved);
        assert_eq!(
            doc.memory.notes[0].fact,
            "Review releases.\nSummarize risk."
        );
        assert_eq!(doc.memory.notes[0].kind, NoteKind::Role);
    }

    #[test]
    fn credentials_cannot_be_saved_suggested_or_restored() {
        let mut doc = Document::default();
        for fact in [
            "line\u{1b}break",
            &"長".repeat(241),
            "Password=example",
            "API_KEY=example",
            "我的密码",
        ] {
            assert!(edit(&mut doc, "a", save("code", fact)).is_err());
        }
        assert!(
            edit(
                &mut doc,
                "b",
                json!({"action":"suggest","key":"secret:", "fact":"example"})
            )
            .is_err()
        );
        assert!(doc.memory.notes.is_empty());
        assert!(doc.memory.suggestions.is_empty());
        edit(&mut doc, "a", save("a", "one")).unwrap();
        edit(
            &mut doc,
            "b",
            json!({"action":"remember","key":"a","fact":"two","revision":1}),
        )
        .unwrap();
        doc.memory.history[0].fact = "token=example".into();
        assert!(
            edit(
                &mut doc,
                "undo",
                json!({"action":"undo","key":"a","revision":2})
            )
            .is_err()
        );
        assert_eq!(doc.memory.notes[0].fact, "two");
    }
}
