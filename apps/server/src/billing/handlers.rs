use crate::{AppState, auth, error::Result};
use actix_web::{HttpRequest, HttpResponse, http::header, web};
use deskfleet_control_store::billing::{CreditRates, Limits, Plan, PlanLimits, TrialSettings};
use serde::Deserialize;
use serde_json::{Value, json};

pub fn configure(config: &mut web::ServiceConfig) {
    config
        .route("/pricing", web::get().to(public_pricing))
        .route("/teams/{teamId}/billing", web::get().to(summary))
        .route("/teams/{teamId}/billing/checkout", web::post().to(checkout))
        .route("/teams/{teamId}/billing/portal", web::post().to(portal))
        .route(
            "/billing/stripe/webhook",
            web::post().to(super::webhook::receive),
        )
        .route("/admin/teams", web::get().to(admin_teams))
        .route("/admin/teams/{teamId}/grant", web::put().to(manual_grant))
        .route("/admin/plan-quotas", web::get().to(plan_quotas))
        .service(
            web::resource("/admin/credit-rates")
                .route(web::get().to(credit_rates))
                .route(web::put().to(update_credit_rates)),
        )
        .service(
            web::resource("/admin/trial-settings")
                .route(web::get().to(trial_settings))
                .route(web::put().to(update_trial_settings)),
        )
        .route(
            "/admin/plan-quotas/{plan}",
            web::put().to(update_plan_quota),
        )
        .route("/daemon/entitlements", web::get().to(entitlements))
        .service(
            web::resource("/daemon/session-admissions")
                .route(web::post().to(reserve))
                .route(web::get().to(admissions)),
        )
        .route(
            "/daemon/session-admissions/release",
            web::post().to(release),
        )
        .route(
            "/daemon/session-admissions/{admissionId}/confirm",
            web::post().to(confirm),
        )
        .route(
            "/daemon/session-admissions/{admissionId}/cancel",
            web::post().to(cancel),
        );
}

async fn public_pricing(s: web::Data<AppState>) -> Result<HttpResponse> {
    let hosted = s.config.billing.hosted;
    let contact = s.billing.enterprise_contact_email().filter(|_| hosted);
    let mut plans = if hosted {
        s.store.list_plan_limits().await?
    } else {
        Vec::new()
    };
    plans.retain(|entry| match entry.plan {
        Plan::Free | Plan::Go | Plan::Pro => true,
        Plan::Enterprise => contact.is_some(),
        Plan::SelfHosted => false,
    });
    let prices = s.billing.catalog_prices().await;
    let trial_days = if hosted && s.billing.enabled() {
        s.store.subscription_trial_days().await?
    } else {
        0
    };
    let cache_control = if prices.is_some() {
        "public, max-age=30"
    } else {
        "no-store"
    };
    Ok(HttpResponse::Ok()
        .insert_header((header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"))
        .insert_header((header::CACHE_CONTROL, cache_control))
        .json(json!({
            "planCatalog": plans,
            "prices": prices,
            "paymentsAvailable": s.billing.enabled(),
            "trialDays": trial_days,
            "enterpriseContactEmail": contact
        })))
}

async fn summary(
    req: HttpRequest,
    s: web::Data<AppState>,
    team: web::Path<String>,
) -> Result<web::Json<Value>> {
    let user = auth::user(&req, &s).await?;
    let role = s.store.team_role(&user.user.id, &team).await?;
    let mut summary = s.store.billing_summary(&team).await?;
    let trial_days = if s.billing.enabled() {
        s.store.subscription_trial_days().await?
    } else {
        0
    };
    let eligible = trial_days > 0 && summary["trialEligible"].as_bool().unwrap_or(false);
    summary["paymentsAvailable"] = json!(s.billing.enabled());
    summary["canManageBilling"] = json!(role == "owner");
    summary["trialDays"] = json!(trial_days);
    summary["trialEligible"] = json!(eligible);
    summary["enterpriseContactEmail"] = json!(s.billing.enterprise_contact_email());
    summary["prices"] = json!(s.billing.catalog_prices().await);
    Ok(web::Json(summary))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Checkout {
    plan: String,
    request_id: String,
    #[serde(default = "default_interval")]
    interval: String,
}
fn default_interval() -> String {
    "month".into()
}
async fn checkout(
    req: HttpRequest,
    s: web::Data<AppState>,
    team: web::Path<String>,
    body: web::Json<Checkout>,
) -> Result<web::Json<Value>> {
    let user = auth::user(&req, &s).await?;
    Ok(web::Json(
        json!({"url":s.billing.checkout(&s.store,&team,&user.user.id,&body.plan,&body.interval,&body.request_id).await?}),
    ))
}
async fn portal(
    req: HttpRequest,
    s: web::Data<AppState>,
    team: web::Path<String>,
) -> Result<web::Json<Value>> {
    let user = auth::user(&req, &s).await?;
    Ok(web::Json(
        json!({"url":s.billing.portal(&s.store,&team,&user.user.id).await?}),
    ))
}
#[derive(Deserialize)]
struct AdminTeamsQuery {
    cursor: Option<String>,
    search: Option<String>,
    limit: Option<usize>,
}
async fn admin_teams(
    req: HttpRequest,
    s: web::Data<AppState>,
    query: web::Query<AdminTeamsQuery>,
) -> Result<web::Json<Value>> {
    let user = auth::user(&req, &s).await?;
    Ok(web::Json(json!(
        s.store
            .admin_billing_teams(
                &user.user.id,
                query.cursor.as_deref(),
                query.search.as_deref(),
                query.limit.unwrap_or(100)
            )
            .await?
    )))
}
async fn plan_quotas(
    req: HttpRequest,
    s: web::Data<AppState>,
) -> Result<web::Json<Vec<PlanLimits>>> {
    let user = auth::user(&req, &s).await?;
    Ok(web::Json(s.store.admin_plan_limits(&user.user.id).await?))
}

async fn update_plan_quota(
    req: HttpRequest,
    s: web::Data<AppState>,
    plan: web::Path<Plan>,
    body: web::Json<Limits>,
) -> Result<web::Json<PlanLimits>> {
    let user = auth::recent(&req, &s).await?;
    Ok(web::Json(
        s.store
            .update_plan_limits(&user.user.id, plan.into_inner(), body.into_inner())
            .await?,
    ))
}

async fn credit_rates(req: HttpRequest, s: web::Data<AppState>) -> Result<web::Json<CreditRates>> {
    let user = auth::user(&req, &s).await?;
    Ok(web::Json(s.store.admin_credit_rates(&user.user.id).await?))
}

async fn update_credit_rates(
    req: HttpRequest,
    s: web::Data<AppState>,
    body: web::Json<CreditRates>,
) -> Result<web::Json<CreditRates>> {
    let user = auth::recent(&req, &s).await?;
    Ok(web::Json(
        s.store
            .update_credit_rates(&user.user.id, body.into_inner())
            .await?,
    ))
}

async fn trial_settings(
    req: HttpRequest,
    s: web::Data<AppState>,
) -> Result<web::Json<TrialSettings>> {
    let user = auth::user(&req, &s).await?;
    Ok(web::Json(
        s.store.admin_trial_settings(&user.user.id).await?,
    ))
}

async fn update_trial_settings(
    req: HttpRequest,
    s: web::Data<AppState>,
    body: web::Json<TrialSettings>,
) -> Result<web::Json<TrialSettings>> {
    let user = auth::recent(&req, &s).await?;
    Ok(web::Json(
        s.store
            .update_trial_settings(&user.user.id, body.into_inner())
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ManualGrant {
    plan: Option<String>,
    expires_at: Option<i64>,
    reason: String,
}
async fn manual_grant(
    req: HttpRequest,
    s: web::Data<AppState>,
    team: web::Path<String>,
    body: web::Json<ManualGrant>,
) -> Result<web::Json<Value>> {
    let user = auth::recent(&req, &s).await?;
    s.store
        .set_manual_grant(
            &user.user.id,
            &team,
            body.plan.as_deref(),
            body.expires_at,
            &body.reason,
        )
        .await?;
    Ok(web::Json(json!({"ok": true})))
}
async fn entitlements(req: HttpRequest, s: web::Data<AppState>) -> Result<web::Json<Value>> {
    let machine = auth::machine(&req, &s).await?;
    Ok(web::Json(
        s.store.team_entitlements(&machine.machine.team_id).await?,
    ))
}
async fn admissions(req: HttpRequest, s: web::Data<AppState>) -> Result<web::Json<Value>> {
    let machine = auth::machine(&req, &s).await?;
    Ok(web::Json(
        json!({"admissions":s.store.session_admissions(&machine.machine.id).await?}),
    ))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reserve {
    operation_id: String,
    kind: String,
    session_id: Option<String>,
}
async fn reserve(
    req: HttpRequest,
    s: web::Data<AppState>,
    body: web::Json<Reserve>,
) -> Result<web::Json<Value>> {
    let machine = auth::machine(&req, &s).await?;
    Ok(web::Json(
        s.store
            .reserve_session(
                &machine.machine.id,
                &body.operation_id,
                &body.kind,
                body.session_id.as_deref(),
            )
            .await?,
    ))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Confirm {
    generation: String,
    session_id: String,
}
async fn confirm(
    req: HttpRequest,
    s: web::Data<AppState>,
    id: web::Path<String>,
    body: web::Json<Confirm>,
) -> Result<web::Json<Value>> {
    let machine = auth::machine(&req, &s).await?;
    Ok(web::Json(
        s.store
            .confirm_session_admission(&machine.machine.id, &id, &body.generation, &body.session_id)
            .await?,
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Generation {
    generation: String,
}
async fn cancel(
    req: HttpRequest,
    s: web::Data<AppState>,
    id: web::Path<String>,
    body: web::Json<Generation>,
) -> Result<web::Json<Value>> {
    let machine = auth::machine(&req, &s).await?;
    s.store
        .cancel_session_admission(&machine.machine.id, &id, &body.generation)
        .await?;
    Ok(web::Json(json!({})))
}
async fn release(
    req: HttpRequest,
    s: web::Data<AppState>,
    body: web::Json<Confirm>,
) -> Result<web::Json<Value>> {
    let machine = auth::machine(&req, &s).await?;
    s.store
        .release_session_admission(&machine.machine.id, &body.session_id, &body.generation)
        .await?;
    Ok(web::Json(json!({})))
}
