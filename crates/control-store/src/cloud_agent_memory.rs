//! Bounded, editable notes scoped to the current Team membership. Removing the
//! membership drops the notes even when the member rejoins the same Team later.
use crate::{
    ControlStore, Error, Result, entities::cp_cloud_agent_memory as memory, now_ms, resource_id,
    secret_hash,
};
use sea_orm::{
    ActiveModelTrait, EntityTrait, QuerySelect, Set, TransactionTrait, sea_query::OnConflict,
};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

const MAX_NOTES: usize = 20;
const RECEIPT_WINDOW: usize = 128;

/// A stable, non-sensitive fact the current member wants to reuse in Team chats.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAgentNote {
    key: String,
    fact: String,
    updated_at: i64,
}

#[derive(Default, Deserialize, Serialize)]
struct Document {
    notes: Vec<CloudAgentNote>,
    // Retain only digests. A delayed replay must not undo a newer correction
    // or resurrect a deleted note within the tool call replay window.
    receipts: VecDeque<(String, String)>,
}

fn validate(text: &str, limit: usize) -> Result<&str> {
    let text = text.trim();
    if text.is_empty() || text.chars().count() > limit || text.chars().any(char::is_control) {
        return Err(Error::Invalid("invalid Super Agent note"));
    }
    Ok(text)
}

impl Document {
    fn apply(&mut self, operation: &str, key: &str, fact: Option<&str>) -> Result<()> {
        let key = validate(key, 48)?;
        let fact = fact.map(|s| validate(s, 240)).transpose()?;
        let fingerprint = secret_hash(&serde_json::to_string(&(key, fact))?);
        if let Some((_, previous)) = self.receipts.iter().find(|(id, _)| id == operation) {
            if *previous != fingerprint {
                return Err(Error::Conflict(
                    "note operation already used for another edit",
                ));
            }
            return Ok(());
        }
        self.notes.retain(|note| note.key != key);
        if let Some(fact) = fact {
            if self.notes.len() >= MAX_NOTES {
                return Err(Error::Conflict(
                    "memory full, forget a note before adding a new one",
                ));
            }
            self.notes.push(CloudAgentNote {
                key: key.to_owned(),
                fact: fact.to_owned(),
                updated_at: now_ms(),
            });
        }
        self.receipts.push_back((operation.to_owned(), fingerprint));
        if self.receipts.len() > RECEIPT_WINDOW {
            self.receipts.pop_front();
        }
        Ok(())
    }
}

impl ControlStore {
    /// Recall only the authenticated sender's notes in this Team.
    pub async fn cloud_agent_notes(&self, team: &str, user: &str) -> Result<Vec<CloudAgentNote>> {
        let row = memory::Entity::find_by_id((resource_id(team)?, user.to_owned()))
            .one(&self.db)
            .await?;
        match row {
            Some(row) => Ok(serde_json::from_value::<Document>(row.document)?.notes),
            None => Ok(Vec::new()),
        }
    }

    /// Set or forget one fact. Locking this member's document serializes simultaneous
    /// edits from different conversations, including across API replicas.
    pub async fn edit_cloud_agent_note(
        &self,
        team: &str,
        user: &str,
        operation: &str,
        key: &str,
        fact: Option<&str>,
    ) -> Result<()> {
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
        document.apply(operation, key, fact)?;
        memory::ActiveModel {
            team_id: Set(team),
            user_id: Set(user.to_owned()),
            document: Set(serde_json::to_value(document)?),
        }
        .update(&tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_does_not_reinstate_corrected_or_forgotten_facts() {
        let mut notes = Document::default();
        notes.apply("first", "lang", Some("EN")).unwrap();
        notes.apply("second", "lang", Some("JA")).unwrap();
        notes.apply("first", "lang", Some("EN")).unwrap();
        assert_eq!(notes.notes.len(), 1);
        assert_eq!(notes.notes[0].fact, "JA");
        assert!(notes.apply("first", "lang", Some("ES")).is_err());
        notes.apply("delete", "lang", None).unwrap();
        notes.apply("second", "lang", Some("JA")).unwrap();
        assert!(notes.notes.is_empty());
    }

    #[test]
    fn full_memory_still_accepts_corrections_and_deletions() {
        let mut notes = Document::default();
        for i in 0..MAX_NOTES {
            notes
                .apply(&i.to_string(), &i.to_string(), Some("fact"))
                .unwrap();
        }
        assert!(notes.apply("extra", "new", Some("extra")).is_err());
        notes.apply("correct", "0", Some("修正")).unwrap();
        notes.apply("delete", "0", None).unwrap();
        notes.apply("extra", "new", Some("extra")).unwrap();
        assert!(notes.apply("bad", "1", Some("line\nbreak")).is_err());
        assert!(notes.apply("bad", "1", Some(&"長".repeat(241))).is_err());
        assert_eq!(notes.notes.len(), MAX_NOTES);
    }
}
