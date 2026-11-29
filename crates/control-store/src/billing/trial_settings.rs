//! Site-wide subscription free-trial configuration and audited updates.
use crate::entities::{cp_site_admins as admins, cp_site_audit as audit, cp_site_settings as site};
use crate::policies::{SiteAction, SitePolicy, authorize};
use crate::{ControlStore, Error, Result, now_ms};
use sea_orm::sea_query::Expr;
use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, QuerySelect, Set, TransactionTrait};
use serde::{Deserialize, Serialize};
use serde_json::json;

/// Maximum trial duration supported by Stripe Checkout `trial_period_days`.
pub const MAX_TRIAL_DAYS: i32 = 730;

/// Site-wide free-trial duration applied to eligible paid subscriptions.
/// Zero disables free trials.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrialSettings {
    pub trial_days: i32,
}

impl TrialSettings {
    fn validate(self) -> Result<()> {
        if (0..=MAX_TRIAL_DAYS).contains(&self.trial_days) {
            Ok(())
        } else {
            Err(Error::Invalid(
                "trialDays must be a whole number between 0 and 730",
            ))
        }
    }
}

impl ControlStore {
    /// Read the configured trial length in days (0 disables trials).
    pub async fn subscription_trial_days(&self) -> Result<i32> {
        site::Entity::find_by_id(true)
            .select_only()
            .column(site::Column::SubscriptionTrialDays)
            .into_tuple::<i32>()
            .one(&self.db)
            .await?
            .ok_or(Error::NotFound)
    }

    /// Read the site-wide trial configuration for site administration.
    pub async fn admin_trial_settings(&self, actor_id: &str) -> Result<TrialSettings> {
        authorize(
            &SitePolicy::new(self.is_site_admin(actor_id).await?),
            SiteAction::ReadSettings,
        )?;
        Ok(TrialSettings {
            trial_days: self.subscription_trial_days().await?,
        })
    }

    /// Replace the site-wide trial duration and record an audit entry.
    pub async fn update_trial_settings(
        &self,
        actor_id: &str,
        settings: TrialSettings,
    ) -> Result<TrialSettings> {
        settings.validate()?;
        let tx = self.db.begin().await?;
        let is_admin = admins::Entity::find_by_id(actor_id)
            .lock_shared()
            .one(&tx)
            .await?
            .is_some();
        authorize(&SitePolicy::new(is_admin), SiteAction::UpdateSettings)?;
        let before = site::Entity::find_by_id(true)
            .select_only()
            .column(site::Column::SubscriptionTrialDays)
            .lock_exclusive()
            .into_tuple::<i32>()
            .one(&tx)
            .await?
            .ok_or(Error::NotFound)?;
        if before != settings.trial_days {
            site::Entity::update_many()
                .col_expr(
                    site::Column::SubscriptionTrialDays,
                    Expr::val(settings.trial_days),
                )
                .filter(site::Column::Singleton.eq(true))
                .exec(&tx)
                .await?;
            audit::Entity::insert(audit::ActiveModel {
                actor_user_id: Set(Some(actor_id.into())),
                source: Set("user".into()),
                action: Set("settings.update".into()),
                before_value: Set(json!({"trialDays": before})),
                after_value: Set(json!({"trialDays": settings.trial_days})),
                occurred_at: Set(now_ms()),
                ..Default::default()
            })
            .exec_without_returning(&tx)
            .await?;
        }
        tx.commit().await?;
        Ok(settings)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trial_days_bounds_allow_disabled_through_stripe_maximum() {
        for days in [0, 1, 7, 14, 30, MAX_TRIAL_DAYS] {
            assert!(TrialSettings { trial_days: days }.validate().is_ok());
        }
        for days in [-1, MAX_TRIAL_DAYS + 1] {
            assert!(TrialSettings { trial_days: days }.validate().is_err());
        }
    }
}
