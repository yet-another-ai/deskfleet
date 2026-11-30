use super::*;
use crate::billing::BillingConfig;
use actix_web::{App, HttpRequest, HttpResponse, HttpServer, web};
use std::{net::TcpListener, sync::Mutex};

fn invoice() -> Value {
    json!({
        "status":"paid", "amount_paid":4500, "amount_due":4500,
        "currency":"usd", "billing_reason":"subscription_create",
        "status_transitions":{"paid_at":1700000000},
        "customer_email":"private@example.test", "description":"private billing details"
    })
}

#[test]
fn paid_fact_requires_payment_evidence_and_preserves_money_timestamp_identity() {
    let mut value = invoice();
    let fact = invoice_fact(
        &value,
        "in_123",
        Some("account-uuid".into()),
        "go",
        "year",
        None,
        false,
    )
    .unwrap();
    assert_eq!(fact.name, "billing_invoice_paid");
    assert_eq!(fact.id, "invoice:in_123:paid");
    assert_eq!(fact.time, 1_700_000_000_000);
    assert_eq!(fact.value, Some(4500));
    assert_eq!(fact.metadata["interval"], "year");
    assert_eq!(fact.metadata["billing_reason"], "subscription_create");
    value["status"] = json!("open");
    value["amount_paid"] = json!(2000);
    assert!(invoice_fact(&value, "in_123", None, "go", "year", None, false).is_none());
    value["status"] = json!("paid");
    value["status_transitions"]["paid_at"] = Value::Null;
    assert!(invoice_fact(&value, "in_123", None, "go", "year", None, false).is_none());
}

#[test]
fn paid_invoice_with_no_cash_payment_remains_a_verified_payment_fact() {
    let mut value = invoice();
    value["amount_paid"] = json!(0);
    value["amount_due"] = json!(0);
    value["billing_reason"] = json!("subscription_update");
    let fact = invoice_fact(&value, "in_credit", None, "go", "month", None, false).unwrap();
    assert_eq!(fact.name, "billing_invoice_paid");
    assert_eq!(fact.value, Some(0));
    assert_eq!(fact.metadata["billing_reason"], "subscription_update");
    assert_eq!(fact.metadata["attribution"], "team_only");

    value["amount_paid"] = json!(-1);
    assert!(invoice_fact(&value, "in_credit", None, "go", "month", None, false).is_none());
    value["amount_paid"] = Value::Null;
    assert!(invoice_fact(&value, "in_credit", None, "go", "month", None, false).is_none());
}

#[test]
fn failed_attempt_survives_later_payment_and_replays_have_the_same_identity() {
    let webhook = PaymentEvent {
        id: "evt_failure".into(),
        event_type: "invoice.payment_failed".into(),
        object_id: "in_123".into(),
        claim_token: "lease".into(),
        occurred_at: Some(1_699_999_000_000),
        payment_attempt: Some(2),
    };
    let fact = invoice_fact(
        &invoice(),
        "in_123",
        Some("account-uuid".into()),
        "pro",
        "month",
        Some(&webhook),
        false,
    )
    .unwrap();
    assert_eq!(fact.name, "billing_invoice_payment_failed");
    assert_eq!(fact.id, "invoice:in_123:failed:2");
    assert_eq!(fact.time, 1_699_999_000_000);
    assert_eq!(fact.value, Some(4500));
    let paid = invoice_fact(
        &invoice(),
        "in_123",
        Some("account-uuid".into()),
        "pro",
        "month",
        None,
        false,
    )
    .unwrap();
    assert_ne!(fact.id, paid.id);
}

#[test]
fn delivery_joins_exact_account_and_team_and_only_serializes_selected_fields() {
    let delivery = BillingAnalyticsDelivery {
        event: invoice_fact(
            &invoice(),
            "in_123",
            Some("account-uuid".into()),
            "go",
            "year",
            None,
            false,
        )
        .unwrap(),
        team_id: "7".into(),
        claim_token: "private-lease".into(),
    };
    let body = request_body(&delivery, "staging");
    let event = &body["events"][0];
    assert_eq!(event["user"]["userID"], "account-uuid");
    assert_eq!(event["user"]["customIDs"]["teamID"], "7");
    assert_eq!(event["user"]["statsigEnvironment"]["tier"], "staging");
    assert_eq!(event["metadata"]["event_id"], "invoice:in_123:paid");
    assert_eq!(event["value"], 4500);
    let encoded = body.to_string();
    assert!(!encoded.contains("private"));
    assert!(!encoded.contains("customer_email"));
    assert!(!encoded.contains("description"));
}

#[derive(Default)]
struct Receiver {
    requests: Mutex<Vec<Value>>,
}

async fn receive(
    req: HttpRequest,
    body: web::Json<Value>,
    receiver: web::Data<Receiver>,
) -> HttpResponse {
    assert_eq!(
        req.headers().get("statsig-api-key").unwrap(),
        "secret-fixture"
    );
    let mut requests = receiver.requests.lock().unwrap();
    requests.push(body.into_inner());
    if requests.len() == 1 {
        HttpResponse::ServiceUnavailable().json(json!({"success":false}))
    } else {
        HttpResponse::Accepted().json(json!({"success":true}))
    }
}

#[actix_web::test]
async fn failed_http_delivery_retries_identical_event_payload_without_exposing_response() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let receiver = web::Data::new(Receiver::default());
    let server_state = receiver.clone();
    let server = HttpServer::new(move || {
        App::new()
            .app_data(server_state.clone())
            .default_service(web::post().to(receive))
    })
    .workers(1)
    .listen(listener)
    .unwrap()
    .run();
    let handle = server.handle();
    let task = actix_web::rt::spawn(server);
    let service = BillingService::new(
        BillingConfig {
            statsig_server_key: Some("secret-fixture".into()),
            statsig_environment: Some("staging".into()),
            ..Default::default()
        },
        "https://web.example.test".into(),
    )
    .unwrap();
    let delivery = BillingAnalyticsDelivery {
        event: invoice_fact(
            &invoice(),
            "in_123",
            Some("account-uuid".into()),
            "go",
            "year",
            None,
            false,
        )
        .unwrap(),
        team_id: "7".into(),
        claim_token: "claim".into(),
    };
    let endpoint = format!("http://{address}/v1/log_event");
    assert!(!service.deliver_analytics(&delivery, &endpoint).await);
    assert!(service.deliver_analytics(&delivery, &endpoint).await);
    {
        let requests = receiver.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0], requests[1]);
    }
    handle.stop(true).await;
    task.await.unwrap().unwrap();
}

#[test]
fn ga_conversion_body_formats_first_subscription_paid_invoice_with_attribution() {
    let mut delivery = BillingAnalyticsDelivery {
        event: invoice_fact(
            &invoice(),
            "in_123",
            Some("account-uuid".into()),
            "go",
            "year",
            None,
            false,
        )
        .unwrap(),
        team_id: "7".into(),
        claim_token: "claim".into(),
    };
    let attribution = MarketingAttribution {
        gclid: Some("gclid-xyz".into()),
        gbraid: None,
        wbraid: None,
        utm_source: Some("google".into()),
        utm_medium: Some("cpc".into()),
        utm_campaign: Some("spring_launch".into()),
        utm_term: None,
        utm_content: None,
        ga_client_id: Some("111.222".into()),
    };
    let body = ga_conversion_body(&delivery, &attribution).unwrap();
    assert_eq!(body["client_id"], "111.222");
    assert_eq!(body["user_id"], "account-uuid");
    assert_eq!(body["timestamp_micros"], 1_700_000_000_000_000_i64);
    let event = &body["events"][0];
    assert_eq!(event["name"], "purchase");
    assert_eq!(event["params"]["transaction_id"], "in_123");
    assert_eq!(event["params"]["value"], 45.0);
    assert_eq!(event["params"]["currency"], "USD");
    assert_eq!(event["params"]["plan"], "go");
    assert_eq!(event["params"]["interval"], "year");
    assert_eq!(event["params"]["gclid"], "gclid-xyz");
    assert_eq!(event["params"]["campaign_source"], "google");
    assert_eq!(event["params"]["campaign_medium"], "cpc");
    assert_eq!(event["params"]["campaign_name"], "spring_launch");

    delivery.event.id = format!("ga:{}", delivery.event.id);
    let retry_body = ga_conversion_body(&delivery, &attribution).unwrap();
    assert_eq!(
        retry_body["events"][0]["params"]["transaction_id"],
        "in_123"
    );

    let mut renewal = invoice();
    renewal["billing_reason"] = json!("subscription_cycle");
    let renewal_delivery = BillingAnalyticsDelivery {
        event: invoice_fact(
            &renewal,
            "in_456",
            Some("account-uuid".into()),
            "go",
            "year",
            None,
            false,
        )
        .unwrap(),
        team_id: "7".into(),
        claim_token: "claim".into(),
    };
    assert!(ga_conversion_body(&renewal_delivery, &attribution).is_none());

    // Zero-dollar trial start invoices do not report a purchase to GA4; the
    // first paid post-trial cycle invoice reports the purchase conversion.
    let mut trial_start = invoice();
    trial_start["amount_paid"] = json!(0);
    trial_start["amount_due"] = json!(0);
    let trial_start_delivery = BillingAnalyticsDelivery {
        event: invoice_fact(
            &trial_start,
            "in_trial_0",
            Some("account-uuid".into()),
            "go",
            "month",
            None,
            false,
        )
        .unwrap(),
        team_id: "7".into(),
        claim_token: "claim".into(),
    };
    assert!(ga_conversion_body(&trial_start_delivery, &attribution).is_none());

    let conversion_delivery = BillingAnalyticsDelivery {
        event: invoice_fact(
            &renewal,
            "in_trial_paid",
            Some("account-uuid".into()),
            "go",
            "year",
            None,
            true,
        )
        .unwrap(),
        team_id: "7".into(),
        claim_token: "claim".into(),
    };
    let conversion = ga_conversion_body(&conversion_delivery, &attribution).unwrap();
    assert_eq!(
        conversion["events"][0]["params"]["transaction_id"],
        "in_trial_paid"
    );
    assert_eq!(conversion["events"][0]["params"]["value"], 45.0);
}

#[test]
fn trial_conversion_fires_once_and_never_double_counts_update_then_cycle() {
    let mut profile = BillingProfile {
        team_id: "7".into(),
        customer_id: Some("cus_1".into()),
        subscription_id: Some("sub_1".into()),
        plan: Some("go".into()),
        subscription_status: Some("trialing".into()),
        paid_through: Some(2_000_000),
        trial_end: Some(2_000_000),
        trial_used_at: Some(1_000_000),
        period_anchor: 1_000_000,
        cancel_at_period_end: false,
        enterprise: false,
        grant_plan: None,
        grant_expires_at: None,
    };
    let mut subscription = json!({
        "id": "sub_1",
        "status": "trialing",
        "trial_end": 2000,
    });
    let update_invoice = json!({
        "status": "paid",
        "amount_paid": 1500,
        "billing_reason": "subscription_update",
    });
    let cycle_invoice = json!({
        "status": "paid",
        "amount_paid": 1500,
        "billing_reason": "subscription_cycle",
    });
    let cycle_line = json!({"period": {"start": 2000, "end": 5000}});

    // While still trialing, an update invoice does not clear trial_end or count as conversion.
    assert!(!is_trial_conversion(
        &profile,
        &subscription,
        "sub_1",
        &update_invoice,
        &cycle_line
    ));

    // When a paid update ends the trial, it counts as the single trial conversion.
    subscription["status"] = json!("active");
    assert!(is_trial_conversion(
        &profile,
        &subscription,
        "sub_1",
        &update_invoice,
        &cycle_line
    ));

    // Once apply_subscription clears profile.trial_end, a subsequent cycle invoice
    // whose period.start matches subscription.trial_end cannot fire a second conversion.
    profile.trial_end = None;
    profile.subscription_status = Some("active".into());
    assert!(!is_trial_conversion(
        &profile,
        &subscription,
        "sub_1",
        &cycle_invoice,
        &cycle_line
    ));
}
