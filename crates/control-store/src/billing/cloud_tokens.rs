//! Team billing for metered model usage in cloud Agent sessions.
use super::{Plan, period_at};
use crate::entities::cp_cloud_token_usage as ledger;
use crate::{ControlStore, Error, Result, now_ms, one_query, resource_id, timestamp};
use sea_orm::prelude::BigDecimal;
use sea_orm::sea_query::{Expr, ExprTrait, Func, OnConflict, Query};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DbErr, EntityTrait, NotSet, QueryFilter, Set, TransactionTrait,
};
use serde::Serialize;
use std::collections::BTreeMap;

/// An incremental usage record at an immutable position in the root eve session stream.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CloudTokenEvent {
    pub session_id: String,
    pub line: i64,
    pub index: i32,
    /// Source event time in UTC milliseconds, including for delayed delivery.
    pub occurred_at: i64,
    pub model: Option<String>,
    pub input_tokens: i64,
    pub output_tokens: i64,
    /// Optional breakdowns already included in input tokens.
    pub cached_read_tokens: Option<i64>,
    pub cached_write_tokens: Option<i64>,
}

impl CloudTokenEvent {
    fn record(&self, team: i64) -> Result<ledger::ActiveModel> {
        if self.session_id.is_empty()
            || self.line < 0
            || self.index < 0
            || chrono::DateTime::from_timestamp_millis(self.occurred_at).is_none()
            || self.input_tokens < 0
            || self.output_tokens < 0
            || self.cached_read_tokens.is_some_and(|value| value < 0)
            || self.cached_write_tokens.is_some_and(|value| value < 0)
        {
            return Err(Error::Invalid("invalid cloud token usage event"));
        }
        Ok(ledger::ActiveModel {
            team_id: Set(team),
            session_id: Set(self.session_id.clone()),
            line: Set(self.line),
            event_index: Set(self.index),
            occurred_at: Set(self.occurred_at),
            model: Set(self.model.clone()),
            input_tokens: Set(self.input_tokens),
            output_tokens: Set(self.output_tokens),
            cached_read_tokens: Set(self.cached_read_tokens),
            cached_write_tokens: Set(self.cached_write_tokens),
            charged_credits: NotSet,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudTokenPeriod {
    pub start: String,
    pub end: String,
    pub plan: Plan,
    pub included_tokens: Option<u64>,
    pub used_tokens: u64,
    pub included_credits: Option<u64>,
    /// Total credits charged in this period, as an exact decimal.
    pub used_credits: String,
    pub admitted: bool,
}

impl ControlStore {
    /// Record a trusted usage event. Exact redelivery returns false.
    ///
    /// # Errors
    /// Rejects invalid counts or source positions, conflicting replays and database failures.
    pub async fn record_cloud_token_usage(
        &self,
        team_id: &str,
        event: &CloudTokenEvent,
    ) -> Result<bool> {
        Ok(self
            .record_cloud_token_batch(team_id, std::slice::from_ref(event))
            .await?
            == 1)
    }

    /// Insert source positions atomically, checking immutable facts on redelivery.
    pub async fn record_cloud_token_batch(
        &self,
        team_id: &str,
        events: &[CloudTokenEvent],
    ) -> Result<u64> {
        let team = resource_id(team_id)?;
        if events.is_empty() {
            return Ok(0);
        }
        let mut positions = BTreeMap::new();
        for event in events {
            let key = (event.session_id.as_str(), event.line, event.index);
            if let Some(previous) = positions.insert(key, event)
                && previous != event
            {
                return Err(Error::Conflict("cloud_token_event_conflict"));
            }
        }
        // All collectors acquire conflicting keys in the same order.
        let ordered: Vec<_> = positions.values().copied().collect();
        let tx = self.db.begin().await?;
        let mut total = 0;
        for chunk in ordered.chunks(256) {
            let records = chunk
                .iter()
                .map(|event| event.record(team))
                .collect::<Result<Vec<_>>>()?;
            let inserted = ledger::Entity::insert_many(records)
                .on_conflict(
                    OnConflict::columns([
                        ledger::Column::TeamId,
                        ledger::Column::SessionId,
                        ledger::Column::Line,
                        ledger::Column::EventIndex,
                    ])
                    .do_nothing()
                    .to_owned(),
                )
                .exec_without_returning(&tx)
                .await?;
            if inserted < chunk.len() as u64 {
                // A new READ COMMITTED statement also sees rows whose concurrent inserts
                // won the conflict. Compare source facts without repricing earlier usage.
                let keys = chunk
                    .iter()
                    .map(|event| (event.session_id.as_str(), event.line, event.index));
                let rows = ledger::Entity::find()
                    .filter(ledger::Column::TeamId.eq(team))
                    .filter(
                        Expr::tuple([
                            Expr::col(ledger::Column::SessionId),
                            Expr::col(ledger::Column::Line),
                            Expr::col(ledger::Column::EventIndex),
                        ])
                        .in_tuples(keys),
                    )
                    .all(&tx)
                    .await?;
                if rows.len() != chunk.len() {
                    return Err(Error::NotFound);
                }
                for row in rows {
                    let key = (row.session_id.as_str(), row.line, row.event_index);
                    let expected = positions.get(&key).ok_or(Error::NotFound)?.record(team)?;
                    let mut record = ledger::ActiveModel::from(row).reset_all();
                    record.charged_credits = NotSet;
                    if record != expected {
                        return Err(Error::Conflict("cloud_token_event_conflict"));
                    }
                }
            }
            total += inserted;
        }
        tx.commit().await?;
        Ok(total)
    }

    /// Summarize this Team's current billing month at its effective plan.
    /// The soft admission decision applies to new turns. Accepted turns report all usage.
    ///
    /// # Errors
    /// Returns an error for an unknown Team or an unreadable ledger.
    pub async fn cloud_token_period(&self, team_id: &str) -> Result<CloudTokenPeriod> {
        let profile = self.billing_profile(team_id).await?;
        let now = now_ms();
        let plan = profile.effective_plan(self.hosted, now)?;
        let (start, end) = period_at(profile.period_anchor, now);
        let total = Expr::col(ledger::Column::InputTokens)
            .sum()
            .add(Expr::col(ledger::Column::OutputTokens).sum());
        // PostgreSQL returns numeric for SUM(bigint). Decode the exact integral value.
        let row = one_query(
            &self.db,
            Query::select()
                .expr_as(Func::coalesce([total, Expr::val(0)]), "tokens")
                .expr_as(
                    Func::coalesce([
                        Expr::col(ledger::Column::ChargedCredits).sum(),
                        Expr::val(0),
                    ]),
                    "credits",
                )
                .from(ledger::Entity)
                .and_where(Expr::col(ledger::Column::TeamId).eq(resource_id(team_id)?))
                .and_where(Expr::col(ledger::Column::OccurredAt).gte(start))
                .and_where(Expr::col(ledger::Column::OccurredAt).lt(end)),
        )
        .await?;
        let used: sea_orm::prelude::Decimal = row.try_get("", "tokens")?;
        let used_credits: BigDecimal = row.try_get("", "credits")?;
        let used_tokens = u64::try_from(used)
            .map_err(|_| DbErr::Type("cloud token total exceeds the supported range".into()))?;
        let included_tokens = self
            .plan_limits(plan)
            .await?
            .super_agent_tokens
            .map(u64::try_from)
            .transpose()
            .map_err(|_| DbErr::Type("negative monthly credit allowance".into()))?;
        let admitted = included_tokens.is_none_or(|limit| used_credits < limit);
        Ok(CloudTokenPeriod {
            start: timestamp(start),
            end: timestamp(end),
            plan,
            used_tokens,
            included_tokens,
            included_credits: included_tokens,
            used_credits: used_credits.normalized().to_plain_string(),
            admitted,
        })
    }
}
