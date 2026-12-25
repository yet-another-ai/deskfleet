use actix_web::{App, http::StatusCode, test, web};
use deskfleet_server::{AppState, config::ServerConfig, configure};
use sea_orm::{ConnectionTrait, Database};
use serde_json::{Value, json};

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn site_routes_enforce_roles_validate_settings_and_recheck_revocations() {
    let url = std::env::var("TEST_DATABASE_URL").expect("set TEST_DATABASE_URL");
    let database = Database::connect(&url).await.unwrap();
    let schema = format!("site_http_{}", uuid::Uuid::new_v4().simple());
    database
        .execute_unprepared(&format!("CREATE SCHEMA {schema}"))
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    let state = web::Data::new(
        AppState::new(ServerConfig {
            bind_addrs: vec!["127.0.0.1:0".parse().unwrap()],
            database_url: format!("{url}{separator}options=-csearch_path%3D{schema}"),
            public_url: "https://control.test".into(),
            web_origins: vec![],
            auth: deskfleet_server::auth::config::AuthConfig::development("https://control.test"),
            billing: deskfleet_server::billing::BillingConfig {
                hosted: true,
                ..Default::default()
            },
            github_app: None,
            push: Default::default(),
            stun_urls: vec![],
            turn_urls: vec![],
            turn_secret: None,
            turn_usage_redis_url: None,
        })
        .await
        .unwrap(),
    );
    let admin = state
        .store
        .verified_user(
            &format!("admin-{}@fixture.test", uuid::Uuid::new_v4()),
            "Admin",
        )
        .await
        .unwrap();
    let member = state
        .store
        .verified_user(
            &format!("member-{}@fixture.test", uuid::Uuid::new_v4()),
            "Member",
        )
        .await
        .unwrap();
    state
        .store
        .create_team(&member.id, "Team administrator's team")
        .await
        .unwrap();
    let admin_login = state.store.new_session(&admin.id).await.unwrap();
    let member_login = state.store.new_session(&member.id).await.unwrap();
    let admin_token = admin_login["token"].as_str().unwrap();
    let member_token = member_login["token"].as_str().unwrap();
    let app = test::init_service(
        App::new()
            .wrap(
                actix_cors::Cors::default()
                    .allowed_origin("https://client.test")
                    .supports_credentials(),
            )
            .app_data(state.clone())
            .configure(configure),
    )
    .await;
    macro_rules! call {
        ($method:ident, $path:expr, $token:expr, $body:expr) => {
            test::call_service(
                &app,
                test::TestRequest::$method()
                    .uri($path)
                    .insert_header(("Authorization", format!("Bearer {}", $token)))
                    .set_json($body)
                    .to_request(),
            )
            .await
        };
    }
    let response =
        test::call_service(&app, test::TestRequest::get().uri("/api/site").to_request()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let defaults: Value = test::read_body_json(response).await;
    assert_eq!(
        defaults,
        json!({"siteName":"DeskFleet","announcement":"","allowTeamCreation":true,"telemetryEnabled":false,"termsOfServiceUrl":"","privacyTermsUrl":""})
    );
    assert_eq!(
        test::call_service(
            &app,
            test::TestRequest::get()
                .uri("/api/admin/site-settings")
                .to_request()
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call!(get, "/api/admin/site-settings", member_token, &json!({})).status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(patch, "/api/admin/site-settings", member_token, &defaults).status(),
        StatusCode::FORBIDDEN
    );
    let me: Value = test::read_body_json(call!(get, "/api/me", admin_token, &json!({}))).await;
    assert_eq!(me["siteAdmin"], false);
    state.store.grant_site_admin(&admin.id).await.unwrap();
    let quota_path = "/api/admin/plan-quotas";
    let pro_path = "/api/admin/plan-quotas/pro";
    let limits = json!({
        "maxActiveSessions": null, "maxTurnsPerSession": 100, "maxMembers": 0,
        "turnBytes": 32_000_000_000_i64, "superAgentTokens": 1500, "teamTurnServers": true,
    });
    assert_eq!(
        call!(get, quota_path, member_token, &json!({})).status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(put, pro_path, member_token, &limits).status(),
        StatusCode::FORBIDDEN
    );
    let mut expected = limits.clone();
    expected["plan"] = json!("pro");
    let response = call!(put, pro_path, admin_token, &limits);
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(test::read_body_json::<Value, _>(response).await, expected);
    assert_eq!(
        call!(
            put,
            "/api/admin/plan-quotas/selfHosted",
            admin_token,
            &limits
        )
        .status(),
        StatusCode::BAD_REQUEST
    );
    let mut missing = limits.clone();
    missing.as_object_mut().unwrap().remove("superAgentTokens");
    assert_eq!(
        call!(put, pro_path, admin_token, &missing).status(),
        StatusCode::BAD_REQUEST
    );
    let mut negative = limits.clone();
    negative["maxMembers"] = json!(-1);
    assert_eq!(
        call!(put, pro_path, admin_token, &negative).status(),
        StatusCode::BAD_REQUEST
    );
    let quotas: Vec<Value> =
        test::read_body_json(call!(get, quota_path, admin_token, &json!({}))).await;
    assert_eq!(quotas.len(), 6);
    assert!(quotas.contains(&expected));

    // A visitor on the separate marketing site sees the operator's current allowances.
    let pricing = test::call_service(
        &app,
        test::TestRequest::get()
            .uri("/api/pricing")
            .insert_header(("Origin", "https://marketing.test"))
            .to_request(),
    )
    .await;
    assert_eq!(pricing.status(), StatusCode::OK);
    assert_eq!(
        pricing
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        "*"
    );
    let pricing: Value = test::read_body_json(pricing).await;
    assert_eq!(
        pricing,
        json!({
            "planCatalog": [quotas[0], quotas[1], quotas[2], expected],
            "prices": [],
            "paymentsAvailable": false,
            "trialDays": 0,
            "enterpriseContactEmail": null
        })
    );

    let trial_path = "/api/admin/trial-settings";
    assert_eq!(
        call!(get, trial_path, member_token, &json!({})).status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(put, trial_path, member_token, &json!({"trialDays": 14})).status(),
        StatusCode::FORBIDDEN
    );
    let initial_trial: Value =
        test::read_body_json(call!(get, trial_path, admin_token, &json!({}))).await;
    assert_eq!(initial_trial, json!({"trialDays": 7}));
    let updated_trial = call!(put, trial_path, admin_token, &json!({"trialDays": 14}));
    assert_eq!(updated_trial.status(), StatusCode::OK);
    assert_eq!(
        test::read_body_json::<Value, _>(updated_trial).await,
        json!({"trialDays": 14})
    );
    assert_eq!(
        call!(put, trial_path, admin_token, &json!({"trialDays": -1})).status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call!(put, trial_path, admin_token, &json!({"trialDays": 731})).status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call!(put, trial_path, admin_token, &json!({"trialDays": 7})).status(),
        StatusCode::OK
    );

    let rates_path = "/api/admin/credit-rates";
    let rates = json!({"input":"0.5","output":"2","cacheRead":"0","cacheWrite":"0.125"});
    assert_eq!(
        call!(get, rates_path, member_token, &json!({})).status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(put, rates_path, member_token, &rates).status(),
        StatusCode::FORBIDDEN
    );
    let initial: Value =
        test::read_body_json(call!(get, rates_path, admin_token, &json!({}))).await;
    assert_eq!(
        initial,
        json!({"input":"1","output":"1","cacheRead":"1","cacheWrite":"1"})
    );
    let response = call!(put, rates_path, admin_token, &rates);
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(test::read_body_json::<Value, _>(response).await, rates);
    let mut invalid = rates.clone();
    invalid["input"] = json!("0.1234567");
    assert_eq!(
        call!(put, rates_path, admin_token, &invalid).status(),
        StatusCode::BAD_REQUEST
    );
    let persisted: Value =
        test::read_body_json(call!(get, rates_path, admin_token, &json!({}))).await;
    assert_eq!(persisted, rates);

    state
        .store
        .database()
        .execute_unprepared("UPDATE cp_login_sessions SET authenticated_at=0")
        .await
        .unwrap();
    let response = call!(put, pro_path, admin_token, &limits);
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        test::read_body_json::<Value, _>(response).await["error"]["code"],
        "recent_authentication_required"
    );
    let response = call!(put, rates_path, admin_token, &initial);
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        test::read_body_json::<Value, _>(response).await["error"]["code"],
        "recent_authentication_required"
    );
    let admin_login = state.store.new_session(&admin.id).await.unwrap();
    let admin_token = admin_login["token"].as_str().unwrap();
    let me: Value = test::read_body_json(call!(get, "/api/me", admin_token, &json!({}))).await;
    assert_eq!(me["siteAdmin"], true);
    let teams: Value =
        test::read_body_json(call!(get, "/api/teams", admin_token, &json!({}))).await;
    assert_eq!(teams, json!([]));
    assert_eq!(
        call!(get, "/api/admin/site-settings", admin_token, &json!({})).status(),
        StatusCode::OK
    );

    let changed = json!({"siteName":"Lab fleet", "announcement":"Welcome", "allowTeamCreation":false,"telemetryEnabled":true,"termsOfServiceUrl":"https://example.test/terms","privacyTermsUrl":"https://example.test/privacy"});
    assert_eq!(
        call!(patch, "/api/admin/site-settings", admin_token, &changed).status(),
        StatusCode::OK
    );
    let public: Value = test::read_body_json(call!(get, "/api/site", "", &json!({}))).await;
    assert_eq!(public, changed);
    for invalid in [
        json!({"siteName":"", "announcement":"", "allowTeamCreation":true,"termsOfServiceUrl":"","privacyTermsUrl":""}),
        json!({"siteName":"Lab fleet", "announcement":"x".repeat(10_001), "allowTeamCreation":true,"termsOfServiceUrl":"","privacyTermsUrl":""}),
        json!({"siteName":"Lab fleet"}),
        json!({"siteName":"Lab fleet", "announcement":"", "allowTeamCreation":"yes","termsOfServiceUrl":"","privacyTermsUrl":""}),
        json!({"siteName":"Lab fleet", "announcement":"", "allowTeamCreation":true,"termsOfServiceUrl":"","privacyTermsUrl":"", "oidcSecret":"not a runtime setting"}),
        json!({"siteName":"Lab fleet", "announcement":"", "allowTeamCreation":true,"termsOfServiceUrl":"javascript:alert(1)","privacyTermsUrl":""}),
        json!({"siteName":"Lab fleet", "announcement":"", "allowTeamCreation":true,"termsOfServiceUrl":"","privacyTermsUrl":"https://user:secret@example.test/privacy"}),
    ] {
        assert_eq!(
            call!(patch, "/api/admin/site-settings", admin_token, &invalid).status(),
            StatusCode::BAD_REQUEST
        );
    }
    for token in [member_token, admin_token] {
        assert_eq!(
            call!(post, "/api/teams", token, &json!({"name":"Closed"})).status(),
            StatusCode::FORBIDDEN
        );
    }
    assert_eq!(
        call!(patch, "/api/admin/site-settings", admin_token, &defaults).status(),
        StatusCode::OK
    );
    assert_eq!(
        call!(post, "/api/teams", member_token, &json!({"name":"Open"})).status(),
        StatusCode::OK
    );
    state.store.revoke_site_admin(&admin.id).await.unwrap();
    assert_eq!(
        call!(put, pro_path, admin_token, &limits).status(),
        StatusCode::FORBIDDEN
    );
    let me: Value = test::read_body_json(call!(get, "/api/me", admin_token, &json!({}))).await;
    assert_eq!(me["siteAdmin"], false);
    assert_eq!(
        call!(get, "/api/admin/site-settings", admin_token, &json!({})).status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(patch, "/api/admin/site-settings", admin_token, &changed).status(),
        StatusCode::FORBIDDEN
    );
    state.store.close().await.unwrap();
    database
        .execute_unprepared(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .unwrap();
    database.close().await.unwrap();
}
