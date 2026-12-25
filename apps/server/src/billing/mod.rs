//! Stripe-hosted checkout and local, payment-verified Team entitlements.
mod analytics;
mod config;
mod gateway;
mod handlers;
mod portal;
mod prices;
mod reconcile;
#[cfg(test)]
mod tests;
mod webhook;
mod worker;

pub use config::BillingConfig;
pub use handlers::configure;

use crate::error::{ApiError, Result};
use actix_web::http::StatusCode;
use deskfleet_control_store::{
    ControlStore,
    billing::{BillingProfile, CheckoutAttempt},
    policies::TeamAction,
};
use gateway::{hosted_url, stripe_id};
use reqwest::Method;
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;

#[derive(Clone)]
pub struct BillingService {
    config: BillingConfig,
    client: reqwest::Client,
    web_url: String,
    api_base: String,
    price_cache: std::sync::Arc<tokio::sync::Mutex<prices::PriceCache>>,
}
pub struct BillingWorker([tokio::task::JoinHandle<()>; 3]);

#[derive(Clone, Copy, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum CheckoutStart {
    Trial,
    Immediate,
}

struct OpenCheckout {
    request_id: String,
    session_id: String,
    open: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Checkout {
    pub plan: String,
    pub request_id: String,
    #[serde(default = "default_interval")]
    pub interval: String,
    /// When omitted, automatically apply a trial if eligible.
    pub start: Option<CheckoutStart>,
}

fn default_interval() -> String {
    "month".into()
}

impl Drop for BillingWorker {
    fn drop(&mut self) {
        for task in &self.0 {
            task.abort();
        }
    }
}

pub(super) fn billing_error(code: &'static str, message: &'static str) -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, code, message)
}

impl BillingService {
    pub fn new(config: BillingConfig, web_url: String) -> Result<Self> {
        crate::initialize_tls_provider();
        config
            .validate()
            .map_err(|e| ApiError::bad(e.to_string()))?;
        let url = url::Url::parse(&web_url)
            .map_err(|_| ApiError::bad("invalid billing return origin"))?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(ApiError::bad("invalid billing return origin"));
        }
        Ok(Self {
            config,
            price_cache: Default::default(),
            web_url: web_url.trim_end_matches('/').into(),
            api_base: "https://api.stripe.com/v1".into(),
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|_| ApiError::internal())?,
        })
    }
    pub fn enabled(&self) -> bool {
        self.config.enabled()
    }
    pub fn enterprise_contact_email(&self) -> Option<&str> {
        self.config.enterprise_contact_email.as_deref()
    }
    fn return_url(&self, team: &str, outcome: &str) -> String {
        format!(
            "{}/?team={team}&settings=plans&billing_return={outcome}",
            self.web_url
        )
    }
    fn require_enabled(&self) -> Result<()> {
        if self.enabled() {
            Ok(())
        } else {
            Err(billing_error(
                "payments_unavailable",
                "Payments are not configured for this installation",
            ))
        }
    }
    pub async fn checkout(
        &self,
        store: &ControlStore,
        team: &str,
        actor: &str,
        request: &Checkout,
    ) -> Result<String> {
        store
            .authorize_team(actor, team, TeamAction::ManageBilling)
            .await?;
        self.require_enabled()?;
        deskfleet_control_store::billing::Plan::paid(&request.plan)?;
        if !matches!(request.interval.as_str(), "month" | "year") {
            return Err(ApiError::bad("interval must be month or year"));
        }
        uuid::Uuid::parse_str(&request.request_id)
            .map_err(|_| ApiError::bad("requestId must be a UUID"))?;
        let lease = store.claim_billing_operation(team).await?.ok_or_else(|| {
            ApiError::new(
                StatusCode::CONFLICT,
                "billing_busy",
                "Another billing operation is in progress",
            )
        })?;
        let result = self
            .checkout_locked(store, team, actor, request, &lease)
            .await;
        store.release_billing_operation(team, &lease).await?;
        result
    }
    async fn checkout_locked(
        &self,
        store: &ControlStore,
        team: &str,
        actor: &str,
        request: &Checkout,
        lease: &str,
    ) -> Result<String> {
        let profile = store.billing_profile(team).await?;
        if profile
            .paid_through
            .is_some_and(|end| end > deskfleet_control_store::now_ms())
            || (profile.subscription_id.is_some()
                && !matches!(
                    profile.subscription_status.as_deref(),
                    Some("canceled" | "incomplete_expired")
                ))
        {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "subscription_exists",
                "Manage the existing subscription in billing",
            ));
        }
        let limits = store
            .plan_limits(deskfleet_control_store::billing::Plan::paid(&request.plan)?)
            .await?;
        let member_count = store.team_member_count(team).await?;
        if let Some(max_members) = limits.max_members
            && member_count > max_members
        {
            if let Some(open) = store.open_checkout(team).await?
                && store
                    .plan_limits(deskfleet_control_store::billing::Plan::paid(&open.plan)?)
                    .await?
                    .max_members
                    .is_some_and(|cap| member_count > cap)
            {
                let inspected = self
                    .inspect_open_checkout(store, team, lease, &profile, open)
                    .await?;
                self.expire_open_checkout(store, team, lease, &inspected)
                    .await?;
            }
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "member_limit",
                "This Team has more members than the selected plan allows",
            ));
        }
        let price = self
            .approved_price(&request.plan, &request.interval)
            .await?;
        if let Some(attempt) = store.checkout_attempt(&request.request_id).await? {
            let start = if attempt.trial_days > 0 {
                CheckoutStart::Trial
            } else {
                CheckoutStart::Immediate
            };
            if attempt.team_id != team
                || attempt.plan != request.plan
                || attempt.billing_interval != request.interval
                || request.start.is_some_and(|choice| choice != start)
            {
                return Err(ApiError::bad("requestId belongs to a different checkout"));
            }
            if !matches!(attempt.status.as_str(), "pending" | "open") {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "checkout_finished",
                    "Start a new checkout request",
                ));
            }
            return self
                .complete_checkout(store, team, lease, &profile, &attempt, &price)
                .await;
        }
        let previous = if let Some(old) = store.open_checkout(team).await? {
            Some(
                self.inspect_open_checkout(store, team, lease, &profile, old)
                    .await?,
            )
        } else {
            None
        };
        // A completed checkout takes precedence over trial eligibility, but
        // an unavailable trial must not invalidate a still-open checkout.
        let trial_days = self
            .checkout_trial_days(store, &profile, request.start)
            .await?;
        if let Some(previous) = previous {
            self.expire_open_checkout(store, team, lease, &previous)
                .await?;
        }
        let attempt = store
            .create_checkout_attempt(
                team,
                lease,
                &request.request_id,
                &request.plan,
                &request.interval,
                actor,
                trial_days,
            )
            .await?;
        self.complete_checkout(store, team, lease, &profile, &attempt, &price)
            .await
    }
    /// Expire an unpaid open checkout whose member cap would be exceeded by a
    /// newly accepted member, while holding the Team's billing lease so no
    /// concurrent checkout can race the membership insert.
    pub async fn accept_invite_after_expiring_open_checkout(
        &self,
        store: &ControlStore,
        team: &str,
        user_id: &str,
        token: &str,
    ) -> Result<deskfleet_protocol::control::Team> {
        if !self.enabled() {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "member_limit",
                "A pending plan checkout limits Team membership",
            ));
        }
        let lease = store.claim_billing_operation(team).await?.ok_or_else(|| {
            ApiError::new(
                StatusCode::CONFLICT,
                "billing_busy",
                "Another billing operation is in progress",
            )
        })?;
        let result = self
            .accept_invite_locked(store, team, user_id, token, &lease)
            .await;
        store.release_billing_operation(team, &lease).await?;
        result
    }
    async fn accept_invite_locked(
        &self,
        store: &ControlStore,
        team: &str,
        user_id: &str,
        token: &str,
        lease: &str,
    ) -> Result<deskfleet_protocol::control::Team> {
        if let Some(open) = store.open_checkout(team).await? {
            let plan = deskfleet_control_store::billing::Plan::paid(&open.plan)?;
            let member_count = store.team_member_count(team).await?;
            if store
                .plan_limits(plan)
                .await?
                .max_members
                .is_some_and(|cap| member_count >= cap)
            {
                let profile = store.billing_profile(team).await?;
                let inspected = self
                    .inspect_open_checkout(store, team, lease, &profile, open)
                    .await?;
                self.expire_open_checkout(store, team, lease, &inspected)
                    .await?;
            }
        }
        Ok(store.accept_invite(user_id, token).await?)
    }
    async fn inspect_open_checkout(
        &self,
        store: &ControlStore,
        team: &str,
        lease: &str,
        profile: &BillingProfile,
        mut old: CheckoutAttempt,
    ) -> Result<OpenCheckout> {
        if old.session_id.is_none() {
            let old_price = self
                .approved_price(&old.plan, &old.billing_interval)
                .await?;
            self.complete_checkout(store, team, lease, profile, &old, &old_price)
                .await?;
            old = store
                .checkout_attempt(&old.request_id)
                .await?
                .ok_or_else(ApiError::internal)?;
        }
        let session_id = old.session_id.ok_or_else(ApiError::internal)?;
        let session = self
            .stripe(
                Method::GET,
                &format!("checkout/sessions/{session_id}"),
                vec![],
                None,
            )
            .await?;
        let open = match session["status"].as_str() {
            Some("complete") => {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "checkout_pending",
                    "Payment is being synchronized",
                ));
            }
            Some("open") => true,
            Some("expired") => false,
            _ => return Err(ApiError::internal()),
        };
        Ok(OpenCheckout {
            request_id: old.request_id,
            session_id,
            open,
        })
    }
    async fn expire_open_checkout(
        &self,
        store: &ControlStore,
        team: &str,
        lease: &str,
        checkout: &OpenCheckout,
    ) -> Result<()> {
        if checkout.open {
            self.stripe(
                Method::POST,
                &format!("checkout/sessions/{}/expire", checkout.session_id),
                vec![],
                Some(&format!("expire-{}", checkout.session_id)),
            )
            .await?;
        }
        store
            .update_checkout_attempt(
                team,
                lease,
                &checkout.request_id,
                &checkout.session_id,
                "expired",
                &[],
            )
            .await?;
        Ok(())
    }
    async fn checkout_trial_days(
        &self,
        store: &ControlStore,
        profile: &BillingProfile,
        start: Option<CheckoutStart>,
    ) -> Result<i32> {
        if start == Some(CheckoutStart::Immediate) {
            return Ok(0);
        }
        let days = store.subscription_trial_days().await?;
        if days > 0
            && profile.is_trial_eligible()
            && !self
                .customer_has_any_subscription(profile.customer_id.as_deref())
                .await?
        {
            return Ok(days);
        }
        if start == Some(CheckoutStart::Trial) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "trial_unavailable",
                "A free trial is no longer available for this Team",
            ));
        }
        Ok(0)
    }
    async fn customer_has_any_subscription(&self, customer: Option<&str>) -> Result<bool> {
        let Some(customer) = customer else {
            return Ok(false);
        };
        let list = self
            .stripe(
                Method::GET,
                "subscriptions",
                vec![
                    ("customer".into(), customer.into()),
                    ("status".into(), "all".into()),
                    ("limit".into(), "1".into()),
                ],
                None,
            )
            .await?;
        Ok(list["data"]
            .as_array()
            .is_some_and(|items| !items.is_empty()))
    }
    async fn complete_checkout(
        &self,
        store: &ControlStore,
        team: &str,
        lease: &str,
        profile: &BillingProfile,
        attempt: &CheckoutAttempt,
        price: &Value,
    ) -> Result<String> {
        if let Some(id) = attempt.session_id.as_deref() {
            let existing = self
                .stripe(
                    Method::GET,
                    &format!("checkout/sessions/{id}"),
                    vec![],
                    None,
                )
                .await?;
            if existing["status"] != "open" {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "checkout_finished",
                    "This checkout has completed or expired",
                ));
            }
            let url = hosted_url(&existing)?;
            let events: Vec<_> = self.checkout_analytics(attempt).into_iter().collect();
            store
                .update_checkout_attempt(team, lease, &attempt.request_id, id, "open", &events)
                .await?;
            return Ok(url);
        }
        let customer = match profile.customer_id.clone() {
            Some(id) => id,
            None => {
                let value = self
                    .stripe(
                        Method::POST,
                        "customers",
                        vec![("metadata[deskfleet_team_id]".into(), team.into())],
                        Some(&format!("deskfleet-customer-{team}")),
                    )
                    .await?;
                let id = stripe_id(&value).ok_or_else(ApiError::internal)?.to_owned();
                store.billing_customer(team, lease, &id).await?;
                id
            }
        };
        let mut params = vec![
            ("mode".into(), "subscription".into()),
            ("customer".into(), customer),
            (
                "line_items[0][price]".into(),
                stripe_id(price).ok_or_else(ApiError::internal)?.into(),
            ),
            ("line_items[0][quantity]".into(), "1".into()),
            (
                "success_url".into(),
                self.return_url(team, "checkout_success"),
            ),
            (
                "cancel_url".into(),
                self.return_url(team, "checkout_cancel"),
            ),
            ("client_reference_id".into(), team.into()),
            (
                "subscription_data[billing_mode][type]".into(),
                "flexible".into(),
            ),
            ("metadata[deskfleet_team_id]".into(), team.into()),
            (
                "metadata[deskfleet_request_id]".into(),
                attempt.request_id.clone(),
            ),
            (
                "subscription_data[metadata][deskfleet_team_id]".into(),
                team.into(),
            ),
            (
                "subscription_data[metadata][deskfleet_request_id]".into(),
                attempt.request_id.clone(),
            ),
        ];
        if attempt.trial_days > 0 {
            params.push((
                "subscription_data[trial_period_days]".into(),
                attempt.trial_days.to_string(),
            ));
        }
        let session = self
            .stripe(
                Method::POST,
                "checkout/sessions",
                params,
                Some(&format!("deskfleet-checkout-{}", attempt.request_id)),
            )
            .await?;
        let url = hosted_url(&session)?;
        let id = stripe_id(&session).ok_or_else(ApiError::internal)?;
        let events: Vec<_> = self.checkout_analytics(attempt).into_iter().collect();
        store
            .update_checkout_attempt(team, lease, &attempt.request_id, id, "open", &events)
            .await?;
        Ok(url)
    }
}
