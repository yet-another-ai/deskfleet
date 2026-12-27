//! Durable, registration-qualified collaboration addresses and delivery receipts.
use crate::{
    ControlStore, Error, Result, entities::cp_session_exchanges as entries, now_ms, resource_id,
};
use sea_orm::sea_query::{Expr, ExprTrait, LockType, OnConflict, Query};
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect,
    TransactionTrait,
};
use serde_json::Value;

pub use entries::Model as SessionExchange;

pub struct ExchangeAddresses<'a> {
    pub owner: &'a str,
    pub recipient: &'a str,
}

/// Host-derived metadata stays bound to the first call across reconnection.
/// The logical payload and destination must be identical on every replay.
fn logical_binding(binding: &Value) -> Value {
    let mut logical = binding.clone();
    if let Some(map) = logical.as_object_mut() {
        map.remove("loginId");
        map.remove("deviceId");
        if map.get("kind").and_then(Value::as_str) == Some("question")
            && let Some(input) = map.get_mut("input").and_then(Value::as_object_mut)
        {
            input.remove("waitContext");
        }
    }
    logical
}

impl crate::CloudSessionGuard {
    pub async fn exchange_superseded(&self, id: &str) -> Result<bool> {
        Ok(entries::Entity::find_by_id(id)
            .one(&self.tx)
            .await?
            .ok_or(Error::NotFound)?
            .superseded_by
            .is_some())
    }
}

impl ControlStore {
    pub async fn finish_session_exchange(
        &self,
        row: &SessionExchange,
        returning: bool,
        retained: bool,
        failure: Option<String>,
    ) -> Result<()> {
        let flag = if returning {
            entries::Column::Returned
        } else {
            entries::Column::Delivered
        };
        let mut q = entries::Entity::update_many()
            .filter(entries::Column::Id.eq(&row.id))
            .filter(flag.eq(false))
            .col_expr(entries::Column::UpdatedAt, Expr::val(now_ms()));
        if failure.is_none() {
            q = q
                .col_expr(flag, Expr::val(true))
                .col_expr(entries::Column::Retained, Expr::val(retained));
        }
        q.col_expr(entries::Column::Failure, Expr::val(failure))
            .exec(&self.db)
            .await?;
        Ok(())
    }
    pub async fn bind_session_exchange(
        &self,
        team: &str,
        user: &str,
        id: &str,
        addresses: ExchangeAddresses<'_>,
        binding: &Value,
        previous_id: Option<&str>,
    ) -> Result<SessionExchange> {
        use entries::Column as C;
        let ExchangeAddresses { owner, recipient } = addresses;
        let team_id = resource_id(team)?;
        let user_id = user;
        let tx = self.db.begin().await?;
        if let Some(previous) = previous_id {
            if binding["owner"]["machineId"] == Value::Null {
                // Order replacement against the hosted gateway's existing per-conversation delivery guard.
                use crate::entities::cp_cloud_sessions as cloud;
                let session = binding["owner"]["sessionId"]
                    .as_str()
                    .ok_or(Error::Invalid("missing cloud session"))?;
                cloud::Entity::find_by_id(session)
                    .filter(cloud::Column::TeamId.eq(team_id))
                    .lock_exclusive()
                    .one(&tx)
                    .await?
                    .ok_or(Error::NotFound)?;
            }
            if previous == id {
                return Err(Error::Invalid("an assignment cannot replace itself"));
            }
            let old = entries::Entity::find_by_id(previous)
                .filter(C::TeamId.eq(team_id))
                .filter(C::UserId.eq(user_id))
                .filter(C::OwnerKey.eq(owner))
                .lock(LockType::Update)
                .one(&tx)
                .await?
                .ok_or(Error::Conflict("unknown assignment to replace"))?;
            if old.binding["kind"] != "assignment"
                || old.superseded_by.as_deref().is_some_and(|next| next != id)
            {
                return Err(Error::Conflict(
                    "the original assignment was already replaced",
                ));
            }
            entries::Entity::update_many()
                .col_expr(C::SupersededBy, Expr::val(id.to_owned()))
                .filter(C::Id.eq(previous))
                .exec(&tx)
                .await?;
        }
        let inserted = tx
            .execute(
                Query::insert()
                    .into_table(entries::Entity)
                    .columns([
                        C::Id,
                        C::TeamId,
                        C::UserId,
                        C::OwnerKey,
                        C::RecipientKey,
                        C::Binding,
                        C::UpdatedAt,
                        C::WaitingTurnId,
                        C::WaitingInputId,
                    ])
                    .values_panic([
                        id.into(),
                        team_id.into(),
                        user_id.into(),
                        owner.into(),
                        recipient.into(),
                        binding.clone().into(),
                        now_ms().into(),
                        binding["input"]["waitContext"]["turnId"]
                            .as_str()
                            .map(String::from)
                            .into(),
                        binding["input"]["waitContext"]["inputId"]
                            .as_str()
                            .map(String::from)
                            .into(),
                    ])
                    .on_conflict(OnConflict::column(C::Id).do_nothing().to_owned()),
            )
            .await?;
        // Serialize the first follow-up against a concurrent stop or replacement
        // after the live Worker probe. A bound input has its own lifetime on replay.
        if inserted.rows_affected() == 1
            && let Some(parent) = binding["continuedFrom"].as_str()
        {
            if parent == id || previous_id.is_some() || binding["kind"] != "assignment" {
                return Err(Error::Invalid("invalid follow-up assignment"));
            }
            let prior = entries::Entity::find_by_id(parent)
                .filter(C::TeamId.eq(team_id))
                .filter(C::UserId.eq(user_id))
                .filter(C::OwnerKey.eq(owner))
                .filter(C::SupersededBy.is_null())
                .lock(LockType::Share)
                .one(&tx)
                .await?
                .ok_or(Error::Conflict("original assignment is no longer active"))?;
            if prior.binding["kind"] != "assignment"
                || prior.binding["recipient"]["registrationId"]
                    != binding["recipient"]["registrationId"]
            {
                return Err(Error::Conflict("follow-up destination changed"));
            }
        }
        let row = entries::Entity::find_by_id(id)
            .filter(C::TeamId.eq(team_id))
            .filter(C::UserId.eq(user_id))
            .one(&tx)
            .await?
            .ok_or(Error::NotFound)?;
        if row.owner_key != owner
            || row.recipient_key != recipient
            || logical_binding(&row.binding) != logical_binding(binding)
        {
            return Err(Error::Conflict(
                "collaboration request already has a different destination or input",
            ));
        }
        if row.superseded_by.is_some() {
            return Err(Error::Conflict("assignment has been superseded"));
        }
        tx.commit().await?;
        Ok(row)
    }
    /// Fence both a previously dispatched assignment and a command fetched from an
    /// objective but never dispatched. The self-reference denotes a stop; another
    /// exchange ID denotes replacement. Receipts and late evidence remain readable.
    pub async fn fence_objective_assignment(
        &self,
        team: &str,
        user: &str,
        id: &str,
        addresses: ExchangeAddresses<'_>,
        tombstone: &Value,
    ) -> Result<SessionExchange> {
        use entries::Column as C;
        let team_id = resource_id(team)?;
        let tx = self.db.begin().await?;
        if tombstone["owner"]["machineId"] == Value::Null {
            use crate::entities::cp_cloud_sessions as cloud;
            let session = tombstone["owner"]["sessionId"]
                .as_str()
                .ok_or(Error::Invalid("missing cloud session"))?;
            cloud::Entity::find_by_id(session)
                .filter(cloud::Column::TeamId.eq(team_id))
                .lock_exclusive()
                .one(&tx)
                .await?
                .ok_or(Error::NotFound)?;
        }
        tx.execute(
            Query::insert()
                .into_table(entries::Entity)
                .columns([
                    C::Id,
                    C::TeamId,
                    C::UserId,
                    C::OwnerKey,
                    C::RecipientKey,
                    C::Binding,
                    C::SupersededBy,
                    C::UpdatedAt,
                ])
                .values_panic([
                    id.into(),
                    team_id.into(),
                    user.into(),
                    addresses.owner.into(),
                    addresses.recipient.into(),
                    tombstone.clone().into(),
                    id.into(),
                    now_ms().into(),
                ])
                .on_conflict(OnConflict::column(C::Id).do_nothing().to_owned()),
        )
        .await?;
        let row = entries::Entity::find_by_id(id)
            .filter(C::TeamId.eq(team_id))
            .filter(C::UserId.eq(user))
            .filter(C::OwnerKey.eq(addresses.owner))
            .lock_exclusive()
            .one(&tx)
            .await?
            .ok_or(Error::NotFound)?;
        if row.binding["kind"] != "assignment"
            || row.binding["recipient"]["registrationId"]
                != tombstone["recipient"]["registrationId"]
        {
            return Err(Error::Conflict("this assignment belongs to another target"));
        }
        entries::Entity::update_many()
            .filter(C::Id.eq(id))
            .filter(C::SupersededBy.is_null())
            .col_expr(C::SupersededBy, Expr::val(id.to_owned()))
            .col_expr(C::UpdatedAt, Expr::val(now_ms()))
            .exec(&tx)
            .await?;
        tx.commit().await?;
        Ok(row)
    }

    pub async fn session_exchange(
        &self,
        team: &str,
        user: &str,
        id: &str,
    ) -> Result<SessionExchange> {
        entries::Entity::find_by_id(id)
            .filter(entries::Column::TeamId.eq(resource_id(team)?))
            .filter(entries::Column::UserId.eq(user))
            .one(&self.db)
            .await?
            .ok_or(Error::NotFound)
    }
    /// Two candidates suffice: at most one is the answer the worker already
    /// consumed while its gateway acknowledgement was still in flight.
    pub async fn blocking_peer_waits(
        &self,
        team: &str,
        user: &str,
        owner: &str,
        input: &str,
        turn: &str,
    ) -> Result<Vec<(String, String)>> {
        use entries::Column as C;
        Ok(entries::Entity::find()
            .select_only()
            .columns([C::Id, C::WaitingTurnId])
            .filter(C::TeamId.eq(resource_id(team)?))
            .filter(C::UserId.eq(user))
            .filter(C::OwnerKey.eq(owner))
            .filter(C::WaitingInputId.eq(input))
            .filter(C::WaitingTurnId.eq(turn).or(C::Returned.eq(false)))
            .limit(2)
            .into_tuple()
            .all(&self.db)
            .await?)
    }
    pub async fn session_exchanges(
        &self,
        team: &str,
        user: &str,
        owner: &str,
        before: Option<&str>,
    ) -> Result<Vec<SessionExchange>> {
        let mut q = entries::Entity::find()
            .filter(entries::Column::TeamId.eq(resource_id(team)?))
            .filter(entries::Column::UserId.eq(user))
            .filter(entries::Column::OwnerKey.eq(owner));
        q = q.filter(entries::Column::RecipientKey.ne(crate::team_objective::TEAM_OBJECTIVE));
        if let Some(before) = before {
            q = q.filter(entries::Column::Id.lt(before));
        }
        Ok(q.order_by_desc(entries::Column::Id)
            .limit(50)
            .all(&self.db)
            .await?)
    }
    /// Only the first answer to this exact wait can be scheduled. A retry can finish delivery.
    pub async fn answer_session_exchange(
        &self,
        row: &SessionExchange,
        answer: &str,
    ) -> Result<SessionExchange> {
        entries::Entity::update_many()
            .col_expr(entries::Column::Answer, Expr::val(answer.to_owned()))
            .col_expr(entries::Column::UpdatedAt, Expr::val(now_ms()))
            .filter(entries::Column::Id.eq(&row.id))
            .filter(entries::Column::Answer.is_null())
            .exec(&self.db)
            .await?;
        let saved = entries::Entity::find_by_id(&row.id)
            .one(&self.db)
            .await?
            .ok_or(Error::NotFound)?;
        if saved.answer.as_deref() != Some(answer) {
            return Err(Error::Conflict("this question already has an answer"));
        }
        Ok(saved)
    }
}
