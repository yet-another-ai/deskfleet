use super::*;
use actix_web::{App, HttpRequest, HttpResponse, HttpServer, web};
use sea_orm::{ConnectionTrait, DbBackend, Statement};
use serde_json::json;
use std::{collections::HashMap, net::TcpListener, sync::Mutex};

mod public_pricing;

#[derive(Default)]
struct Provider {
    customer: String,
    team: String,
    sessions: HashMap<String, Value>,
    requests: HashMap<String, (String, String)>,
    subscription: Option<Value>,
    historical_invoices: HashMap<String, Value>,
    price_reads: Vec<String>,
    price_reads_remaining: Option<usize>,
    portal_configurations: Vec<String>,
    checkout_trials: Vec<Option<String>>,
    created: usize,
    expired: usize,
}
async fn provider(
    req: HttpRequest,
    body: web::Bytes,
    state: web::Data<Mutex<Provider>>,
) -> HttpResponse {
    assert_eq!(
        req.headers().get("Stripe-Version").unwrap(),
        "2026-09-30.endive"
    );
    let fields: HashMap<String, String> = url::form_urlencoded::parse(&body).into_owned().collect();
    let path = req.path();
    let mut state = state.lock().unwrap();
    let value = if let Some(plan) = path.strip_prefix("/v1/prices/price_") {
        state.price_reads.push(plan.into());
        if let Some(remaining) = state.price_reads_remaining.as_mut() {
            if *remaining == 0 {
                return HttpResponse::ServiceUnavailable().finish();
            }
            *remaining -= 1;
        }
        let yearly = plan.ends_with("_year");
        let base = plan.trim_end_matches("_year");
        let unit_amount = match (base, yearly) {
            ("solo", false) => 200,
            ("solo", true) => 2000,
            ("go", false) => 500,
            ("go", true) => 5000,
            (_, false) => 1500,
            (_, true) => 15000,
        };
        json!({"id":format!("price_{plan}"),"active":true,"type":"recurring","recurring":{"interval":if yearly{"year"}else{"month"},"interval_count":1},"unit_amount":unit_amount,"currency":"usd","product":format!("prod_{base}")})
    } else if path == "/v1/billing_portal/configurations/bpc_deskfleet" {
        json!({
            "id":"bpc_deskfleet","active":true,
            "features":{
                "subscription_update":{
                    "enabled":true,"default_allowed_updates":["price"],
                    "proration_behavior":"always_invoice",
                    "schedule_at_period_end":{"conditions":[]},
                    "products":[
                        {"product":"prod_solo","prices":["price_solo","price_solo_year"]},
                        {"product":"prod_go","prices":["price_go","price_go_year"]},
                        {"product":"prod_pro","prices":["price_pro","price_pro_year"]}
                    ]
                },
                "subscription_cancel":{"enabled":true,"mode":"at_period_end"},
                "invoice_history":{"enabled":true},
                "payment_method_update":{"enabled":true}
            }
        })
    } else if path == "/v1/billing_portal/sessions" && req.method() == "POST" {
        assert_eq!(fields["customer"], state.customer);
        assert!(fields["return_url"].starts_with("https://web.example.test/"));
        assert!(fields["return_url"].ends_with("billing_return=portal"));
        state
            .portal_configurations
            .push(fields["configuration"].clone());
        let id = format!("bps_{}", uuid::Uuid::new_v4());
        json!({"id":id,"url":format!("https://billing.stripe.com/p/session/{id}")})
    } else if path == "/v1/customers" {
        state.team = fields["metadata[deskfleet_team_id]"].clone();
        if state.customer.is_empty() {
            state.customer = format!("cus_{}", uuid::Uuid::new_v4());
        }
        json!({"id":state.customer})
    } else if path == "/v1/checkout/sessions" && req.method() == "POST" {
        assert_eq!(fields["mode"], "subscription");
        assert_eq!(fields["subscription_data[billing_mode][type]"], "flexible");
        assert_eq!(fields["line_items[0][quantity]"], "1");
        assert_eq!(fields["customer"], state.customer);
        assert!(fields["success_url"].starts_with("https://web.example.test/"));
        assert!(fields["success_url"].ends_with("billing_return=checkout_success"));
        assert!(fields["cancel_url"].ends_with("billing_return=checkout_cancel"));
        let key = req
            .headers()
            .get("Idempotency-Key")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let raw = String::from_utf8(body.to_vec()).unwrap();
        if let Some((id, original)) = state.requests.get(&key) {
            assert_eq!(
                original, &raw,
                "provider retries must preserve exact parameters"
            );
            state.sessions[id].clone()
        } else {
            state.created += 1;
            assert!(
                !fields.contains_key("payment_method_collection"),
                "checkout trials must require an upfront payment method"
            );
            state
                .checkout_trials
                .push(fields.get("subscription_data[trial_period_days]").cloned());
            let id = format!("cs_{}_{}", state.team, state.created);
            let value = json!({"id":id,"url":format!("https://checkout.stripe.com/c/pay/{id}"),"status":"open","customer":state.customer,"metadata":{"deskfleet_team_id":state.team,"deskfleet_request_id":fields["metadata[deskfleet_request_id]"]}});
            state.requests.insert(key, (id.clone(), raw));
            state.sessions.insert(id, value.clone());
            value
        }
    } else if let Some(suffix) = path.strip_prefix("/v1/checkout/sessions/") {
        let id = suffix.trim_end_matches("/expire");
        if suffix.ends_with("/expire") {
            state.expired += 1;
            state.sessions.get_mut(id).unwrap()["status"] = json!("expired");
        }
        state.sessions[id].clone()
    } else if path == "/v1/subscriptions" {
        json!({"data":state.subscription.clone().into_iter().collect::<Vec<_>>(),"has_more":false})
    } else if path.starts_with("/v1/subscriptions/") {
        state.subscription.clone().unwrap()
    } else if let Some(id) = path.strip_prefix("/v1/invoices/") {
        state
            .historical_invoices
            .get(id)
            .cloned()
            .unwrap_or_else(|| state.subscription.as_ref().unwrap()["latest_invoice"].clone())
    } else {
        panic!("unexpected provider request {path}")
    };
    HttpResponse::Ok().json(value)
}

fn fixture_config() -> BillingConfig {
    BillingConfig {
        hosted: true,
        stripe_secret_key: Some("sk_test_fixture".into()),
        stripe_webhook_secret: Some("whsec_fixture".into()),
        solo_price_id: Some("price_solo".into()),
        go_price_id: Some("price_go".into()),
        pro_price_id: Some("price_pro".into()),
        solo_yearly_price_id: Some("price_solo_year".into()),
        go_yearly_price_id: Some("price_go_year".into()),
        pro_yearly_price_id: Some("price_pro_year".into()),
        portal_configuration_id: Some("bpc_deskfleet".into()),
        enterprise_contact_email: None,
        statsig_server_key: Some("secret-fixture".into()),
        statsig_environment: None,
        ga_measurement_id: None,
        ga_api_secret: None,
    }
}

#[actix_web::test]
#[ignore = "requires PostgreSQL TEST_DATABASE_URL; Stripe is replaced by a local HTTP fixture"]
async fn checkout_recovery_and_verified_payment_projection() {
    let store =
        ControlStore::connect(&std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL"))
            .await
            .unwrap()
            .with_hosted_mode(true);
    let user = store
        .verified_user(
            &format!("checkout-{}@example.test", uuid::Uuid::new_v4()),
            "Owner",
        )
        .await
        .unwrap();
    let team = store.create_team(&user.id, "Checkout").await.unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let provider_state = web::Data::new(Mutex::new(Provider::default()));
    let server_state = provider_state.clone();
    let server = HttpServer::new(move || {
        App::new()
            .app_data(server_state.clone())
            .default_service(web::route().to(provider))
    })
    .listen(listener)
    .unwrap()
    .run();
    let handle = server.handle();
    let task = actix_web::rt::spawn(server);
    let config = fixture_config();
    let mut service = BillingService::new(config, "https://web.example.test".into()).unwrap();
    service.api_base = format!("http://{address}/v1");
    let mut request: Checkout = serde_json::from_value(json!({
        "plan": "go", "requestId": uuid::Uuid::new_v4().to_string()
    }))
    .unwrap();
    let second = uuid::Uuid::new_v4().to_string();
    let url = service
        .checkout(&store, &team.id, &user.id, &request)
        .await
        .unwrap();
    assert_eq!(
        service
            .checkout(&store, &team.id, &user.id, &request)
            .await
            .unwrap(),
        url
    );
    assert_eq!(provider_state.lock().unwrap().created, 1);
    // Model a lost database response after Stripe created the session. Reusing
    // its provider request identity recovers it before a replacement is created.
    store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "UPDATE cp_checkout_attempts SET session_id=NULL,status='pending' WHERE request_id=$1",
            vec![request.request_id.into()],
        ))
        .await
        .unwrap();
    request.request_id = second.clone();
    request.start = Some(CheckoutStart::Immediate);
    service
        .checkout(&store, &team.id, &user.id, &request)
        .await
        .unwrap();
    assert_eq!(provider_state.lock().unwrap().created, 2);
    assert_eq!(provider_state.lock().unwrap().expired, 1);
    let now = deskfleet_control_store::now_ms() / 1000;
    let sub = format!("sub_{}", uuid::Uuid::new_v4());
    {
        let mut state = provider_state.lock().unwrap();
        let customer = state.customer.clone();
        state
            .sessions
            .get_mut(&format!("cs_{}_2", team.id))
            .unwrap()["status"] = json!("complete");
        state
            .sessions
            .get_mut(&format!("cs_{}_2", team.id))
            .unwrap()["subscription"] = json!(sub);
        state.subscription = Some(json!({
            "id":sub,"customer":customer,
            "metadata":{"deskfleet_team_id":team.id,"deskfleet_request_id":second},
            "items":{"data":[{"price":{"id":"price_go"},"quantity":1,"current_period_end":now+86_400}]},
            "status":"active","billing_mode":{"type":"flexible"},
            "billing_cycle_anchor":now-10,"cancel_at_period_end":false,"cancel_at":null,
            "latest_invoice":{
                "id":format!("in_{}_initial",team.id),
                "parent":{"type":"subscription_details","subscription_details":{"subscription":sub}},
                "customer":customer,"status":"open","currency":"usd",
                "billing_reason":"subscription_create","amount_due":500,
                "lines":{"data":[{"pricing":{"type":"price_details","price_details":{"price":"price_go"}},"period":{"end":now+86_400},"amount":500}]}
            }
        }));
    }
    // The completed session already has a Stripe subscription, but local billing
    // is still catching up. Either entry point must report the pending payment.
    for start in [CheckoutStart::Immediate, CheckoutStart::Trial] {
        request.request_id = uuid::Uuid::new_v4().to_string();
        request.start = Some(start);
        let pending = service
            .checkout(&store, &team.id, &user.id, &request)
            .await
            .unwrap_err();
        assert_eq!(pending.code, "checkout_pending");
    }
    // Model a crash before the atomic session/outbox commit. Reconciliation must
    // recover both completion and its created fact without another client call.
    store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "UPDATE cp_checkout_attempts SET session_id=NULL,status='pending' WHERE request_id=$1",
            vec![second.clone().into()],
        ))
        .await
        .unwrap();
    store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "DELETE FROM cp_billing_analytics WHERE event_id=$1",
            vec![format!("checkout:{second}").into()],
        ))
        .await
        .unwrap();
    provider_state.lock().unwrap().price_reads_remaining = Some(1);
    service.reconcile_team(&store, &team.id).await.unwrap();
    assert_eq!(
        store
            .checkout_attempt(&second)
            .await
            .unwrap()
            .unwrap()
            .status,
        "complete"
    );
    assert_eq!(
        store.team_entitlements(&team.id).await.unwrap()["plan"],
        "free"
    );
    {
        let mut state = provider_state.lock().unwrap();
        let subscription = state.subscription.as_mut().unwrap();
        subscription["latest_invoice"]["status"] = json!("paid");
        subscription["latest_invoice"]["amount_paid"] = json!(500);
        subscription["latest_invoice"]["status_transitions"]["paid_at"] = json!(now);
    }
    let paid_event = deskfleet_control_store::billing::PaymentEvent {
        id: format!("evt_{}_paid", team.id),
        event_type: "invoice.paid".into(),
        object_id: format!("in_{}_initial", team.id),
        claim_token: "claim".into(),
        occurred_at: Some(now * 1000),
        payment_attempt: Some(1),
    };
    provider_state.lock().unwrap().price_reads_remaining = Some(1);
    assert!(service.process_event(&store, &paid_event).await.is_err());
    assert_eq!(
        store.team_entitlements(&team.id).await.unwrap()["plan"],
        "go"
    );
    // The historical-analytics fetch failed, but entitlement verification used
    // its one successful Price response and already committed paid coverage.
    provider_state.lock().unwrap().price_reads_remaining = None;
    service.process_event(&store, &paid_event).await.unwrap();
    let anchor = store.billing_profile(&team.id).await.unwrap().period_anchor;
    service.reconcile_team(&store, &team.id).await.unwrap();
    // The original failure remains measurable even if success preceded processing
    // its signed webhook. The paid invoice is not emitted again on this repair.
    service
        .process_event(
            &store,
            &deskfleet_control_store::billing::PaymentEvent {
                id: format!("evt_{}_failed", team.id),
                event_type: "invoice.payment_failed".into(),
                object_id: format!("in_{}_initial", team.id),
                claim_token: "claim".into(),
                occurred_at: Some((now - 5) * 1000),
                payment_attempt: Some(1),
            },
        )
        .await
        .unwrap();
    {
        let mut state = provider_state.lock().unwrap();
        let original = state.subscription.as_ref().unwrap()["latest_invoice"].clone();
        state
            .historical_invoices
            .insert(paid_event.object_id.clone(), original);
        let subscription = state.subscription.as_mut().unwrap();
        subscription["items"]["data"][0]["price"]["id"] = json!("price_pro");
        subscription["latest_invoice"]["lines"]["data"][0]["pricing"]["price_details"]["price"] =
            json!("price_pro");
        subscription["latest_invoice"]["status"] = json!("open");
        subscription["latest_invoice"]["id"] = json!(format!("in_{}_upgrade", team.id));
        subscription["latest_invoice"]["billing_reason"] = json!("subscription_update");
    }
    service.reconcile_team(&store, &team.id).await.unwrap();
    assert_eq!(
        store.team_entitlements(&team.id).await.unwrap()["plan"],
        "go"
    );
    {
        let mut state = provider_state.lock().unwrap();
        let subscription = state.subscription.as_mut().unwrap();
        subscription["latest_invoice"]["status"] = json!("paid");
    }
    service.reconcile_team(&store, &team.id).await.unwrap();
    assert_eq!(
        store.team_entitlements(&team.id).await.unwrap()["plan"],
        "pro"
    );
    assert_eq!(
        store.billing_profile(&team.id).await.unwrap().period_anchor,
        anchor
    );
    provider_state.lock().unwrap().price_reads.clear();
    service.process_event(&store, &paid_event).await.unwrap();
    assert_eq!(provider_state.lock().unwrap().price_reads, ["pro", "go"]);
    // A later Portal actor is attributed only to their own action; renewal keeps
    // the original checkout actor and its independent provider invoice identity.
    let portal_actor = store
        .verified_user(
            &format!("portal-{}@example.test", uuid::Uuid::new_v4()),
            "Administrator",
        )
        .await
        .unwrap();
    service
        .record_portal(
            &store,
            &team.id,
            &portal_actor.id,
            &json!({"id":format!("bps_{}",team.id)}),
        )
        .await
        .unwrap();
    {
        let mut state = provider_state.lock().unwrap();
        let subscription = state.subscription.as_mut().unwrap();
        subscription["items"]["data"][0]["current_period_end"] = json!(now + 172_800);
        let invoice = &mut subscription["latest_invoice"];
        invoice["id"] = json!(format!("in_{}_renewal", team.id));
        invoice["billing_reason"] = json!("subscription_cycle");
        invoice["amount_paid"] = json!(1500);
        invoice["amount_due"] = json!(1500);
        invoice["lines"]["data"][0]["amount"] = json!(1500);
        invoice["lines"]["data"][0]["period"]["end"] = json!(now + 172_800);
    }
    service.reconcile_team(&store, &team.id).await.unwrap();
    service.reconcile_team(&store, &team.id).await.unwrap();
    assert_eq!(
        store.billing_profile(&team.id).await.unwrap().paid_through,
        Some((now + 172_800) * 1000)
    );
    {
        let mut state = provider_state.lock().unwrap();
        let subscription = state.subscription.as_mut().unwrap();
        subscription["cancel_at"] = subscription["items"]["data"][0]["current_period_end"].clone();
    }
    service.reconcile_team(&store, &team.id).await.unwrap();
    service.reconcile_team(&store, &team.id).await.unwrap();
    assert!(
        store
            .billing_profile(&team.id)
            .await
            .unwrap()
            .cancel_at_period_end
    );
    provider_state
        .lock()
        .unwrap()
        .subscription
        .as_mut()
        .unwrap()["cancel_at"] = json!(null);
    service.reconcile_team(&store, &team.id).await.unwrap();
    assert!(
        !store
            .billing_profile(&team.id)
            .await
            .unwrap()
            .cancel_at_period_end
    );
    provider_state
        .lock()
        .unwrap()
        .subscription
        .as_mut()
        .unwrap()["status"] = json!("canceled");
    service.reconcile_team(&store, &team.id).await.unwrap();
    service.reconcile_team(&store, &team.id).await.unwrap();
    let events: Vec<Value> = store
        .database()
        .query_all_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "SELECT event FROM cp_billing_analytics WHERE team_id=$1",
            vec![team.id.parse::<i64>().unwrap().into()],
        ))
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.try_get("", "event").unwrap())
        .collect();
    for (name, count) in [
        ("billing_checkout_created", 2),
        ("billing_portal_opened", 1),
        ("billing_invoice_paid", 3),
        ("billing_invoice_payment_failed", 1),
        ("billing_subscription_cancel_scheduled", 1),
        ("billing_subscription_cancel_reverted", 1),
        ("billing_subscription_ended", 1),
    ] {
        assert_eq!(
            events.iter().filter(|event| event["name"] == name).count(),
            count,
            "{name}"
        );
    }
    assert!(events.iter().all(|event| event["user_id"]
        == if event["name"] == "billing_portal_opened" {
            portal_actor.id.as_str()
        } else {
            user.id.as_str()
        }));
    assert!(
        events
            .iter()
            .filter(|event| event["name"] == "billing_checkout_created")
            .all(|event| event["id"]
                == format!(
                    "checkout:{}",
                    event["metadata"]["request_id"].as_str().unwrap()
                ))
    );
    for reason in [
        "subscription_create",
        "subscription_update",
        "subscription_cycle",
    ] {
        assert_eq!(
            events
                .iter()
                .filter(|event| event["name"] == "billing_invoice_paid"
                    && event["metadata"]["billing_reason"] == reason)
                .count(),
            1
        );
    }
    handle.stop(true).await;
    task.await.unwrap().unwrap();
}

/// Model Stripe's authoritative subscription and its credit/debit proration lines.
fn subscription_update(
    state: &web::Data<Mutex<Provider>>,
    price: &str,
    end: i64,
    credit: i64,
    debit: i64,
    paid: bool,
) {
    let mut state = state.lock().unwrap();
    let subscription = state.subscription.as_mut().unwrap();
    let previous_price = subscription["items"]["data"][0]["price"]["id"].clone();
    let previous_end = subscription["items"]["data"][0]["current_period_end"].clone();
    subscription["items"]["data"][0]["price"]["id"] = json!(price);
    subscription["items"]["data"][0]["current_period_end"] = json!(end);
    subscription["status"] = json!(if paid { "active" } else { "past_due" });
    subscription["latest_invoice"] = json!({
        "id":format!("in_{}",uuid::Uuid::new_v4()),
        "parent":{"type":"subscription_details","subscription_details":{"subscription":subscription["id"]}},
        "customer":subscription["customer"],
        "status":if paid {"paid"}else{"open"},"currency":"usd",
        "billing_reason":"subscription_update","total":credit+debit,
        "amount_due":(credit+debit).max(0),
        "amount_paid":if paid {(credit+debit).max(0)}else{0},
        "lines":{"has_more":false,"data":[
            {"pricing":{"type":"price_details","price_details":{"price":previous_price}},"period":{"end":previous_end},"amount":credit},
            {"pricing":{"type":"price_details","price_details":{"price":price}},"period":{"end":end},"amount":debit}
        ]}
    });
}

#[actix_web::test]
#[ignore = "requires PostgreSQL TEST_DATABASE_URL; Stripe is replaced by a local HTTP fixture"]
async fn one_portal_applies_paid_plan_and_interval_changes_without_resetting_usage() {
    let store =
        ControlStore::connect(&std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL"))
            .await
            .unwrap()
            .with_hosted_mode(true);
    let user = store
        .verified_user(
            &format!("portal-changes-{}@example.test", uuid::Uuid::new_v4()),
            "Owner",
        )
        .await
        .unwrap();
    let team = store.create_team(&user.id, "Portal changes").await.unwrap();
    let customer = format!("cus_{}", uuid::Uuid::new_v4());
    let lease = store
        .claim_billing_operation(&team.id)
        .await
        .unwrap()
        .unwrap();
    store
        .billing_customer(&team.id, &lease, &customer)
        .await
        .unwrap();
    store
        .release_billing_operation(&team.id, &lease)
        .await
        .unwrap();
    let now = deskfleet_control_store::now_ms() / 1000;
    let anchor = now - 86_400;
    let month_end = now + 29 * 86_400;
    let year_end = now + 365 * 86_400;
    let subscription = format!("sub_{}", uuid::Uuid::new_v4());
    let provider_state = web::Data::new(Mutex::new(Provider {
        customer: customer.clone(),
        team: team.id.clone(),
        subscription: Some(json!({
            "id":subscription,"customer":customer,"metadata":{"deskfleet_team_id":team.id},
            "items":{"data":[{"quantity":1,"price":{"id":"price_go"},"current_period_end":month_end}]},
            "status":"active","billing_mode":{"type":"flexible"},"billing_cycle_anchor":anchor,
            "cancel_at_period_end":false,"cancel_at":null,
            "latest_invoice":{
                "id":format!("in_{}",uuid::Uuid::new_v4()),
                "parent":{"type":"subscription_details","subscription_details":{"subscription":subscription}},
                "customer":customer,"status":"paid","currency":"usd",
                "amount_paid":500,"total":500,
                "lines":{"data":[{"pricing":{"type":"price_details","price_details":{"price":"price_go"}},"period":{"end":month_end},"amount":500}]}
            }
        })),
        ..Provider::default()
    }));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server_state = provider_state.clone();
    let server = HttpServer::new(move || {
        App::new()
            .app_data(server_state.clone())
            .default_service(web::route().to(provider))
    })
    .listen(listener)
    .unwrap()
    .run();
    let handle = server.handle();
    let task = actix_web::rt::spawn(server);
    let mut config = fixture_config();
    config.statsig_server_key = None;
    let mut service = BillingService::new(config, "https://web.example.test".into()).unwrap();
    service.api_base = format!("http://{address}/v1");
    service.reconcile_team(&store, &team.id).await.unwrap();
    assert_eq!(
        store.team_entitlements(&team.id).await.unwrap()["plan"],
        "go"
    );

    // Seed already collected usage in a complete minute before any interval switch.
    // Switching billing intervals must not make this paid-period usage disappear.
    store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "INSERT INTO cp_turn_usage_minutes(team_id,minute_at,sent_bytes) VALUES($1,$2,1234)",
            vec![
                team.id.parse::<i64>().unwrap().into(),
                ((now - 300) / 60 * 60_000).into(),
            ],
        ))
        .await
        .unwrap();
    let summary = store.billing_summary(&team.id).await.unwrap();
    assert_eq!(summary["usage"]["relayedBytes"], "1234");
    assert!(
        service
            .portal(&store, &team.id, &user.id)
            .await
            .unwrap()
            .starts_with("https://billing.stripe.com/")
    );

    // Even if Stripe's subscription item has already changed, an unpaid upgrade
    // must retain the last paid plan and deadline.
    subscription_update(&provider_state, "price_pro", month_end, -250, 750, false);
    service.reconcile_team(&store, &team.id).await.unwrap();
    let unpaid = store.billing_profile(&team.id).await.unwrap();
    assert_eq!(unpaid.plan.as_deref(), Some("go"));
    assert_eq!(unpaid.paid_through, Some(month_end * 1000));
    {
        let mut state = provider_state.lock().unwrap();
        let subscription = state.subscription.as_mut().unwrap();
        subscription["status"] = json!("active");
        subscription["latest_invoice"]["status"] = json!("paid");
        subscription["latest_invoice"]["amount_paid"] = json!(500);
    }
    service.reconcile_team(&store, &team.id).await.unwrap();
    assert_eq!(
        store.team_entitlements(&team.id).await.unwrap()["plan"],
        "pro"
    );

    for (price, plan, end, credit, debit) in [
        ("price_go", "go", month_end, -750, 250),
        ("price_go_year", "go", year_end, -250, 5000),
        ("price_pro_year", "pro", year_end, -2500, 7500),
        ("price_pro", "pro", month_end + 86_400, -7500, 1500),
        ("price_go", "go", month_end + 86_400, -750, 250),
        ("price_pro_year", "pro", year_end + 20, -250, 15000),
        ("price_go", "go", month_end + 30, -15000, 500),
    ] {
        let initially_paid = price != "price_go_year";
        subscription_update(&provider_state, price, end, credit, debit, initially_paid);
        if !initially_paid {
            let before = store.billing_profile(&team.id).await.unwrap();
            service.reconcile_team(&store, &team.id).await.unwrap();
            let unpaid = store.billing_profile(&team.id).await.unwrap();
            assert_eq!(unpaid.plan, before.plan);
            assert_eq!(unpaid.paid_through, before.paid_through);
            assert_eq!(unpaid.period_anchor, before.period_anchor);
            let mut state = provider_state.lock().unwrap();
            let subscription = state.subscription.as_mut().unwrap();
            subscription["status"] = json!("active");
            subscription["latest_invoice"]["status"] = json!("paid");
            subscription["latest_invoice"]["amount_paid"] = json!((credit + debit).max(0));
        }
        service.reconcile_team(&store, &team.id).await.unwrap();
        let profile = store.billing_profile(&team.id).await.unwrap();
        assert_eq!(profile.plan.as_deref(), Some(plan), "{price}");
        assert_eq!(profile.paid_through, Some(end * 1000), "{price}");
        assert_eq!(profile.period_anchor, anchor * 1000, "{price}");
        let updated = store.billing_summary(&team.id).await.unwrap();
        assert_eq!(updated["plan"], plan, "{price}");
        assert_eq!(updated["usage"]["relayedBytes"], "1234", "{price}");
        assert_eq!(updated["period"], summary["period"], "{price}");
        if price == "price_go_year" {
            service.portal(&store, &team.id, &user.id).await.unwrap();
        }
    }
    assert_eq!(
        provider_state.lock().unwrap().portal_configurations,
        ["bpc_deskfleet", "bpc_deskfleet"]
    );
    handle.stop(true).await;
    task.await.unwrap().unwrap();
}

#[actix_web::test]
async fn display_prices_use_configured_stripe_offers_and_share_cache() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let provider_state = web::Data::new(Mutex::new(Provider::default()));
    let server_state = provider_state.clone();
    let server = HttpServer::new(move || {
        App::new()
            .app_data(server_state.clone())
            .default_service(web::route().to(provider))
    })
    .listen(listener)
    .unwrap()
    .run();
    let handle = server.handle();
    let task = actix_web::rt::spawn(server);
    let mut service =
        BillingService::new(fixture_config(), "https://web.example.test".into()).unwrap();
    service.api_base = format!("http://{address}/v1");
    let prices = serde_json::to_value(service.prices().await.unwrap()).unwrap();
    assert_eq!(
        prices,
        json!([
            {"plan":"solo","interval":"month","unitAmount":200,"currency":"usd"},
            {"plan":"go","interval":"month","unitAmount":500,"currency":"usd"},
            {"plan":"pro","interval":"month","unitAmount":1500,"currency":"usd"},
            {"plan":"solo","interval":"year","unitAmount":2000,"currency":"usd"},
            {"plan":"go","interval":"year","unitAmount":5000,"currency":"usd"},
            {"plan":"pro","interval":"year","unitAmount":15000,"currency":"usd"}
        ])
    );
    service.clone().prices().await.unwrap();
    assert_eq!(provider_state.lock().unwrap().price_reads.len(), 6);
    *service.price_cache.lock().await = None;
    provider_state.lock().unwrap().price_reads_remaining = Some(0);
    assert!(service.prices().await.is_err());
    assert!(service.prices().await.unwrap().is_none());
    handle.stop(true).await;
    task.await.unwrap().unwrap();
    let disabled =
        BillingService::new(BillingConfig::default(), "https://web.example.test".into()).unwrap();
    assert!(disabled.prices().await.unwrap().unwrap().is_empty());
}

#[actix_web::test]
async fn slow_failed_catalog_refresh_does_not_queue_other_teams_or_repeat_requests() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use tokio::sync::Semaphore;
    use tokio::time::timeout;

    let started = Arc::new(Semaphore::new(0));
    let release = Arc::new(Semaphore::new(0));
    let requests = Arc::new(AtomicUsize::new(0));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = {
        let started = started.clone();
        let release = release.clone();
        let requests = requests.clone();
        HttpServer::new(move || {
            let started = started.clone();
            let release = release.clone();
            let requests = requests.clone();
            App::new().default_service(web::route().to(move || {
                let started = started.clone();
                let release = release.clone();
                let requests = requests.clone();
                async move {
                    requests.fetch_add(1, Ordering::SeqCst);
                    started.add_permits(1);
                    release.acquire().await.unwrap().forget();
                    HttpResponse::ServiceUnavailable().finish()
                }
            }))
        })
        .listen(listener)
        .unwrap()
        .run()
    };
    let handle = server.handle();
    let server_task = actix_web::rt::spawn(server);
    let mut service =
        BillingService::new(fixture_config(), "https://web.example.test".into()).unwrap();
    service.api_base = format!("http://{address}/v1");
    let refresh_service = service.clone();
    let refresh = actix_web::rt::spawn(async move { refresh_service.prices().await });
    timeout(Duration::from_secs(5), started.acquire_many(6))
        .await
        .unwrap()
        .unwrap()
        .forget();
    for _ in 0..8 {
        assert!(
            timeout(Duration::from_millis(100), service.clone().prices())
                .await
                .unwrap()
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(requests.load(Ordering::SeqCst), 6);
    release.add_permits(6);
    assert!(refresh.await.unwrap().is_err());
    for _ in 0..8 {
        assert!(service.clone().prices().await.unwrap().is_none());
    }
    assert_eq!(requests.load(Ordering::SeqCst), 6);
    // Expiring the failure cooldown lets the next request retry the provider.
    service.price_cache.lock().await.as_mut().unwrap().0 -= Duration::from_secs(31);
    release.add_permits(6);
    assert!(service.prices().await.is_err());
    assert!(requests.load(Ordering::SeqCst) > 6);
    handle.stop(true).await;
    server_task.await.unwrap().unwrap();
}

#[actix_web::test]
#[ignore = "requires PostgreSQL TEST_DATABASE_URL; Stripe is replaced by a local HTTP fixture"]
async fn free_trial_lifecycle_usage_conversion_and_single_trial_eligibility() {
    let store =
        ControlStore::connect(&std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL"))
            .await
            .unwrap()
            .with_hosted_mode(true);
    let admin = store
        .verified_user(
            &format!("trial-admin-{}@example.test", uuid::Uuid::new_v4()),
            "Admin",
        )
        .await
        .unwrap();
    store.grant_site_admin(&admin.id).await.unwrap();
    let user = store
        .verified_user(
            &format!("trial-owner-{}@example.test", uuid::Uuid::new_v4()),
            "Owner",
        )
        .await
        .unwrap();
    let team = store.create_team(&user.id, "Trial Team").await.unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let provider_state = web::Data::new(Mutex::new(Provider::default()));
    let server_state = provider_state.clone();
    let server = HttpServer::new(move || {
        App::new()
            .app_data(server_state.clone())
            .default_service(web::route().to(provider))
    })
    .listen(listener)
    .unwrap()
    .run();
    let handle = server.handle();
    let task = actix_web::rt::spawn(server);
    let mut service =
        BillingService::new(fixture_config(), "https://web.example.test".into()).unwrap();
    service.api_base = format!("http://{address}/v1");

    // Immediate checkout skips the configured trial even for a new Team.
    store
        .update_trial_settings(
            &admin.id,
            deskfleet_control_store::billing::TrialSettings { trial_days: 7 },
        )
        .await
        .unwrap();
    let mut request: Checkout = serde_json::from_value(json!({
        "plan": "go", "interval": "month", "requestId": uuid::Uuid::new_v4().to_string(),
        "start": "immediate"
    }))
    .unwrap();
    let paid_url = service
        .checkout(&store, &team.id, &user.id, &request)
        .await
        .unwrap();
    assert_eq!(provider_state.lock().unwrap().checkout_trials, vec![None]);

    // Reusing the paid request ID must never redirect a trial user to a charge.
    request.start = Some(CheckoutStart::Trial);
    let conflict = service
        .checkout(&store, &team.id, &user.id, &request)
        .await
        .unwrap_err();
    assert_eq!(conflict.code, "invalid_request");

    // A genuinely unavailable trial leaves the open paid checkout usable.
    provider_state.lock().unwrap().subscription = Some(json!({"status": "canceled"}));
    request.request_id = uuid::Uuid::new_v4().to_string();
    let unavailable = service
        .checkout(&store, &team.id, &user.id, &request)
        .await
        .unwrap_err();
    assert_eq!(unavailable.code, "trial_unavailable");
    assert_eq!(provider_state.lock().unwrap().expired, 0);
    provider_state.lock().unwrap().subscription = None;

    let req_id = uuid::Uuid::new_v4().to_string();
    request.request_id = req_id.clone();
    let url = service
        .checkout(&store, &team.id, &user.id, &request)
        .await
        .unwrap();
    assert_ne!(url, paid_url);
    assert_eq!(provider_state.lock().unwrap().expired, 1);

    // The trial request retains its original length when the site setting changes.
    store
        .update_trial_settings(
            &admin.id,
            deskfleet_control_store::billing::TrialSettings { trial_days: 14 },
        )
        .await
        .unwrap();
    // Simulate lost DB write after Stripe created the session, forcing an idempotent retry.
    store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "UPDATE cp_checkout_attempts SET session_id=NULL,status='pending' WHERE request_id=$1",
            vec![req_id.clone().into()],
        ))
        .await
        .unwrap();
    assert_eq!(
        service
            .checkout(&store, &team.id, &user.id, &request)
            .await
            .unwrap(),
        url
    );
    assert_eq!(
        provider_state.lock().unwrap().checkout_trials,
        vec![None, Some("7".to_owned())]
    );
    // Restore default 7-day trial setting for other tests sharing the database.
    store
        .update_trial_settings(
            &admin.id,
            deskfleet_control_store::billing::TrialSettings { trial_days: 7 },
        )
        .await
        .unwrap();

    // Complete checkout with a 7-day trialing subscription and $0 paid invoice.
    let now = deskfleet_control_store::now_ms() / 1000;
    let trial_start = now - 3600;
    let trial_end = now + 6 * 86_400;
    let sub = format!("sub_trial_{}", uuid::Uuid::new_v4());
    {
        let mut state = provider_state.lock().unwrap();
        let customer = state.customer.clone();
        state
            .sessions
            .get_mut(&format!("cs_{}_2", team.id))
            .unwrap()["status"] = json!("complete");
        state
            .sessions
            .get_mut(&format!("cs_{}_2", team.id))
            .unwrap()["subscription"] = json!(sub);
        state.subscription = Some(json!({
            "id": sub,
            "customer": customer,
            "metadata": {"deskfleet_team_id": team.id, "deskfleet_request_id": req_id},
            "items": {"data": [{"price": {"id": "price_go"}, "quantity": 1, "current_period_end": trial_end}]},
            "status": "trialing",
            "billing_mode": {"type": "flexible"},
            "trial_start": trial_start,
            "trial_end": trial_end,
            "billing_cycle_anchor": trial_end,
            "cancel_at_period_end": false,
            "cancel_at": null,
            "latest_invoice": {
                "id": format!("in_{}_trial", team.id),
                "parent": {"type": "subscription_details", "subscription_details": {"subscription": sub}},
                "customer": customer,
                "status": "paid",
                "currency": "usd",
                "billing_reason": "subscription_create",
                "amount_due": 0,
                "amount_paid": 0,
                "status_transitions": {"paid_at": trial_start},
                "lines": {"data": [{
                    "pricing": {"type": "price_details", "price_details": {"price": "price_go"}},
                    "period": {"start": trial_start, "end": trial_end},
                    "amount": 0
                }]}
            }
        }));
    }
    service.reconcile_team(&store, &team.id).await.unwrap();
    let profile = store.billing_profile(&team.id).await.unwrap();
    assert_eq!(
        store.team_entitlements(&team.id).await.unwrap()["plan"],
        "go"
    );
    assert_eq!(profile.subscription_status.as_deref(), Some("trialing"));
    assert_eq!(profile.paid_through, Some(trial_end * 1000));
    assert_eq!(profile.trial_end, Some(trial_end * 1000));
    assert_eq!(profile.trial_used_at, Some(trial_start * 1000));
    assert_eq!(profile.period_anchor, trial_start * 1000);
    assert!(!profile.is_trial_eligible());

    // Usage during the trial is counted inside the trial's full monthly allowance window.
    store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "INSERT INTO cp_turn_usage_minutes(team_id,minute_at,sent_bytes) VALUES($1,$2,4096)",
            vec![
                team.id.parse::<i64>().unwrap().into(),
                ((now - 300) / 60 * 60_000).into(),
            ],
        ))
        .await
        .unwrap();
    assert_eq!(
        store.billing_summary(&team.id).await.unwrap()["usage"]["relayedBytes"],
        "4096"
    );

    // Process customer.subscription.trial_will_end webhook (including replay dedupe).
    let will_end = deskfleet_control_store::billing::PaymentEvent {
        id: format!("evt_{}_will_end", team.id),
        event_type: "customer.subscription.trial_will_end".into(),
        object_id: sub.clone(),
        claim_token: "claim".into(),
        occurred_at: Some(now * 1000),
        payment_attempt: None,
    };
    service.process_event(&store, &will_end).await.unwrap();
    service.process_event(&store, &will_end).await.unwrap();

    // Trial converts to paid active subscription with a real paid cycle invoice.
    let first_paid_start = now - 60;
    let first_paid_end = first_paid_start + 30 * 86_400;
    {
        let mut state = provider_state.lock().unwrap();
        let customer = state.customer.clone();
        let subscription = state.subscription.as_mut().unwrap();
        subscription["status"] = json!("active");
        subscription["trial_end"] = json!(first_paid_start);
        subscription["billing_cycle_anchor"] = json!(first_paid_start);
        subscription["items"]["data"][0]["current_period_end"] = json!(first_paid_end);
        subscription["latest_invoice"] = json!({
            "id": format!("in_{}_first_paid", team.id),
            "parent": {"type": "subscription_details", "subscription_details": {"subscription": sub}},
            "customer": customer,
            "status": "paid",
            "currency": "usd",
            "billing_reason": "subscription_cycle",
            "amount_due": 500,
            "amount_paid": 500,
            "status_transitions": {"paid_at": first_paid_start},
            "lines": {"data": [{
                "pricing": {"type": "price_details", "price_details": {"price": "price_go"}},
                "period": {"start": first_paid_start, "end": first_paid_end},
                "amount": 500
            }]}
        });
    }
    service.reconcile_team(&store, &team.id).await.unwrap();
    let converted = store.billing_profile(&team.id).await.unwrap();
    assert_eq!(converted.subscription_status.as_deref(), Some("active"));
    assert_eq!(converted.paid_through, Some(first_paid_end * 1000));
    assert_eq!(converted.trial_end, None);
    assert_eq!(converted.trial_used_at, Some(trial_start * 1000));
    assert_eq!(converted.period_anchor, first_paid_start * 1000);
    // Converting to the first paid period re-anchors monthly usage for a fresh allowance.
    assert_eq!(
        store.billing_summary(&team.id).await.unwrap()["usage"]["relayedBytes"],
        "0"
    );

    // Check analytics facts: trial started, trial_will_end (once), and paid trial_conversion.
    let events: Vec<Value> = store
        .database()
        .query_all_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "SELECT event FROM cp_billing_analytics WHERE team_id=$1",
            vec![team.id.parse::<i64>().unwrap().into()],
        ))
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.try_get("", "event").unwrap())
        .collect();
    assert_eq!(
        events
            .iter()
            .filter(|e| e["name"] == "billing_trial_started")
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| e["name"] == "billing_trial_will_end")
            .count(),
        1
    );
    assert!(events.iter().any(|e| {
        e["name"] == "billing_invoice_paid"
            && e["value"] == 500
            && e["metadata"]["trial_conversion"] == "true"
    }));

    // A later subscription_cycle invoice with period.start == trial_end must not
    // record a second trial_conversion once profile.trial_end has already cleared.
    {
        let mut state = provider_state.lock().unwrap();
        let customer = state.customer.clone();
        let subscription = state.subscription.as_mut().unwrap();
        subscription["latest_invoice"] = json!({
            "id": format!("in_{}_post_conversion_cycle", team.id),
            "parent": {"type": "subscription_details", "subscription_details": {"subscription": sub}},
            "customer": customer,
            "status": "paid",
            "currency": "usd",
            "billing_reason": "subscription_cycle",
            "amount_due": 500,
            "amount_paid": 500,
            "status_transitions": {"paid_at": first_paid_start + 1},
            "lines": {"data": [{
                "pricing": {"type": "price_details", "price_details": {"price": "price_go"}},
                "period": {"start": first_paid_start, "end": first_paid_end},
                "amount": 500
            }]}
        });
    }
    service.reconcile_team(&store, &team.id).await.unwrap();
    let events_after_cycle: Vec<Value> = store
        .database()
        .query_all_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "SELECT event FROM cp_billing_analytics WHERE team_id=$1",
            vec![team.id.parse::<i64>().unwrap().into()],
        ))
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.try_get("", "event").unwrap())
        .collect();
    assert_eq!(
        events_after_cycle
            .iter()
            .filter(|e| e["metadata"]["trial_conversion"] == "true")
            .count(),
        1
    );

    // After cancellation and expiry, a new checkout on this Team receives no trial.
    {
        let mut state = provider_state.lock().unwrap();
        let subscription = state.subscription.as_mut().unwrap();
        subscription["status"] = json!("canceled");
        subscription["items"]["data"][0]["current_period_end"] = json!(now - 10);
    }
    service.reconcile_team(&store, &team.id).await.unwrap();
    store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "UPDATE cp_billing_profiles SET paid_through=$2 WHERE team_id=$1",
            vec![
                team.id.parse::<i64>().unwrap().into(),
                ((now - 10) * 1000).into(),
            ],
        ))
        .await
        .unwrap();
    let mut next: Checkout = serde_json::from_value(json!({
        "plan": "pro", "interval": "year", "requestId": uuid::Uuid::new_v4().to_string(),
        "start": "trial"
    }))
    .unwrap();
    let unavailable = service
        .checkout(&store, &team.id, &user.id, &next)
        .await
        .unwrap_err();
    assert_eq!(unavailable.status, StatusCode::CONFLICT);
    assert_eq!(unavailable.code, "trial_unavailable");

    next.start = None;
    service
        .checkout(&store, &team.id, &user.id, &next)
        .await
        .unwrap();
    assert_eq!(
        provider_state.lock().unwrap().checkout_trials,
        vec![None, Some("7".to_owned()), None]
    );
    handle.stop(true).await;
    task.await.unwrap().unwrap();
}

#[actix_web::test]
#[ignore = "requires PostgreSQL TEST_DATABASE_URL; Stripe is replaced by a local HTTP fixture"]
async fn solo_member_growth_expires_open_checkout_and_completed_checkout_blocks_join() {
    let store =
        ControlStore::connect(&std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL"))
            .await
            .unwrap()
            .with_hosted_mode(true);
    let owner = store
        .verified_user(
            &format!("solo-owner-{}@example.test", uuid::Uuid::new_v4()),
            "Owner",
        )
        .await
        .unwrap();
    let guest_email = format!("solo-guest-{}@example.test", uuid::Uuid::new_v4());
    let guest = store.verified_user(&guest_email, "Guest").await.unwrap();
    let team = store.create_team(&owner.id, "Solo Team").await.unwrap();
    let invite = store
        .invite(&owner.id, &team.id, &guest_email, "member")
        .await
        .unwrap();
    let invite_token = invite["token"].as_str().unwrap().to_owned();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let provider_state = web::Data::new(Mutex::new(Provider::default()));
    let server_state = provider_state.clone();
    let server = HttpServer::new(move || {
        App::new()
            .app_data(server_state.clone())
            .default_service(web::route().to(provider))
    })
    .listen(listener)
    .unwrap()
    .run();
    let handle = server.handle();
    let task = actix_web::rt::spawn(server);
    let mut service =
        BillingService::new(fixture_config(), "https://web.example.test".into()).unwrap();
    service.api_base = format!("http://{address}/v1");

    // 1-member Free Team opens a Solo Checkout session.
    let solo_req: Checkout = serde_json::from_value(json!({
        "plan": "solo",
        "requestId": uuid::Uuid::new_v4().to_string(),
        "start": "immediate"
    }))
    .unwrap();
    service
        .checkout(&store, &team.id, &owner.id, &solo_req)
        .await
        .unwrap();
    assert_eq!(provider_state.lock().unwrap().created, 1);

    // Accepting an invite detects the open Solo checkout, expires it on Stripe,
    // and then admits the second member so the old Stripe URL can no longer be paid.
    match store
        .accept_invite_or_blocked_checkout(&guest.id, &invite_token)
        .await
        .unwrap()
    {
        deskfleet_control_store::AcceptInviteResult::BlockedByOpenCheckout { team_id } => {
            assert_eq!(team_id, team.id);
        }
        deskfleet_control_store::AcceptInviteResult::Accepted(_) => {
            panic!("second member must not join while an open Solo checkout is payable");
        }
    }
    let joined = service
        .accept_invite_after_expiring_open_checkout(&store, &team.id, &guest.id, &invite_token)
        .await
        .unwrap();
    assert_eq!(joined.id, team.id);
    assert_eq!(provider_state.lock().unwrap().expired, 1);
    assert!(store.open_checkout(&team.id).await.unwrap().is_none());

    // Now that the Team has 2 members, Solo checkout is rejected with member_limit.
    let retry_err = service
        .checkout(&store, &team.id, &owner.id, &solo_req)
        .await
        .unwrap_err();
    assert_eq!(retry_err.status, StatusCode::CONFLICT);
    assert_eq!(retry_err.code, "member_limit");

    // On a second Team, if the Solo Checkout session is already complete on Stripe,
    // accepting the invite must reject with checkout_pending without expiring it.
    provider_state.lock().unwrap().customer.clear();
    let team2 = store
        .create_team(&owner.id, "Solo Paid Team")
        .await
        .unwrap();
    let invite2 = store
        .invite(&owner.id, &team2.id, &guest_email, "member")
        .await
        .unwrap();
    let invite2_token = invite2["token"].as_str().unwrap().to_owned();
    let solo_req2: Checkout = serde_json::from_value(json!({
        "plan": "solo",
        "requestId": uuid::Uuid::new_v4().to_string(),
        "start": "immediate"
    }))
    .unwrap();
    service
        .checkout(&store, &team2.id, &owner.id, &solo_req2)
        .await
        .unwrap();
    {
        let mut state = provider_state.lock().unwrap();
        state
            .sessions
            .get_mut(&format!("cs_{}_2", team2.id))
            .unwrap()["status"] = json!("complete");
    }
    let pending_err = service
        .accept_invite_after_expiring_open_checkout(&store, &team2.id, &guest.id, &invite2_token)
        .await
        .unwrap_err();
    assert_eq!(pending_err.status, StatusCode::CONFLICT);
    assert_eq!(pending_err.code, "checkout_pending");
    assert_eq!(provider_state.lock().unwrap().expired, 1);
    assert_eq!(store.team_member_count(&team2.id).await.unwrap(), 1);

    handle.stop(true).await;
    task.await.unwrap().unwrap();
}
