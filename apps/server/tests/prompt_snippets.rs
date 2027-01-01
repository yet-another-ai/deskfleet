//! Prompt snippet cloud sync belongs to the signed-in account and validates its document.
use actix_web::{App, http::StatusCode, test, web};
use deskfleet_server::{AppState, auth::config::AuthConfig, config::ServerConfig, configure};
use sea_orm::{ConnectionTrait, Database};
use serde_json::{Value, json};

async fn state() -> (web::Data<AppState>, sea_orm::DatabaseConnection, String) {
    let database_url = std::env::var("TEST_DATABASE_URL").unwrap();
    let database = Database::connect(&database_url).await.unwrap();
    let schema = format!("prompt_snippets_http_{}", uuid::Uuid::new_v4().simple());
    database
        .execute_unprepared(&format!("CREATE SCHEMA {schema}"))
        .await
        .unwrap();
    let separator = if database_url.contains('?') { '&' } else { '?' };
    let scoped_url = format!("{database_url}{separator}options=-csearch_path%3D{schema}");
    let config = ServerConfig {
        bind_addrs: vec!["127.0.0.1:0".parse().unwrap()],
        database_url: scoped_url,
        public_url: "http://localhost".into(),
        web_origins: vec!["http://localhost".into()],
        auth: AuthConfig::development("http://localhost"),
        github_app: None,
        billing: Default::default(),
        stun_urls: vec![],
        turn_urls: vec![],
        turn_secret: None,
        turn_usage_redis_url: None,
        push: Default::default(),
    };
    let state = web::Data::new(AppState::new(config).await.unwrap());
    (state, database, schema)
}

fn bearer(method: actix_web::http::Method, uri: &str, token: &str) -> test::TestRequest {
    test::TestRequest::default()
        .method(method)
        .uri(uri)
        .insert_header(("Authorization", format!("Bearer {token}")))
}

#[actix_web::test]
#[ignore = "requires real PostgreSQL TEST_DATABASE_URL"]
async fn prompt_snippets_sync_per_account_and_validate_updates() {
    let (state, database, schema) = state().await;
    let owner = state
        .store
        .verified_user("owner@example.test", "Owner")
        .await
        .unwrap();
    let other = state
        .store
        .verified_user("other@example.test", "Other")
        .await
        .unwrap();
    let owner_token = state.store.new_session(&owner.id).await.unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let other_token = state.store.new_session(&other.id).await.unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let app = test::init_service(App::new().app_data(state.clone()).configure(configure)).await;

    let response = test::call_service(
        &app,
        test::TestRequest::get()
            .uri("/api/me/prompt-snippets")
            .to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let response = test::call_service(
        &app,
        bearer(
            actix_web::http::Method::GET,
            "/api/me/prompt-snippets",
            &owner_token,
        )
        .to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let empty: Value = test::read_body_json(response).await;
    assert_eq!(
        empty,
        json!({"snippets": [], "revision": 0, "updatedAt": null})
    );

    let stale_initial = json!({
        "snippets": [
            {"id": "one", "command": "review", "description": "", "content": "Wrong base."}
        ],
        "expectedRevision": 1
    });
    let response = test::call_service(
        &app,
        bearer(
            actix_web::http::Method::PUT,
            "/api/me/prompt-snippets",
            &owner_token,
        )
        .set_json(stale_initial)
        .to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);

    let snippets = json!({
        "snippets": [
            {"id": "one", "command": "/review", "description": " Review a diff ", "content": "Review the change."},
            {"id": "two", "command": "ship", "description": "", "content": "Prepare the release."}
        ],
        "expectedRevision": 0
    });
    let response = test::call_service(
        &app,
        bearer(
            actix_web::http::Method::PUT,
            "/api/me/prompt-snippets",
            &owner_token,
        )
        .set_json(snippets)
        .to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let saved: Value = test::read_body_json(response).await;
    assert_eq!(saved["revision"], 1);
    assert_eq!(saved["snippets"][0]["command"], "review");
    assert_eq!(saved["snippets"][0]["description"], "Review a diff");
    assert!(saved["updatedAt"].is_string());

    for invalid in [
        json!({"expectedRevision": -1, "snippets": []}),
        json!({"expectedRevision": 1, "snippets": [{"id": "one", "command": "review", "description": "", "content": "One"}, {"id": "two", "command": "REVIEW", "description": "", "content": "Two"}]}),
        json!({"expectedRevision": 1, "snippets": [{"id": "one", "command": "i-have-adhd", "description": "", "content": "Reserved"}]}),
        json!({"expectedRevision": 1, "snippets": [{"id": "one", "command": "two words", "description": "", "content": "Invalid"}]}),
        json!({"expectedRevision": 1, "snippets": [{"id": "one", "command": "review", "description": "", "content": " "}]}),
    ] {
        let response = test::call_service(
            &app,
            bearer(
                actix_web::http::Method::PUT,
                "/api/me/prompt-snippets",
                &owner_token,
            )
            .set_json(invalid)
            .to_request(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    let response = test::call_service(
        &app,
        bearer(
            actix_web::http::Method::GET,
            "/api/me/prompt-snippets",
            &other_token,
        )
        .to_request(),
    )
    .await;
    let other_view: Value = test::read_body_json(response).await;
    assert_eq!(other_view["snippets"], json!([]));
    assert_eq!(other_view["revision"], 0);

    let stale_overwrite = json!({
        "snippets": [
            {"id": "one", "command": "review", "description": "", "content": "Stale overwrite."}
        ],
        "expectedRevision": 0
    });
    let response = test::call_service(
        &app,
        bearer(
            actix_web::http::Method::PUT,
            "/api/me/prompt-snippets",
            &owner_token,
        )
        .set_json(stale_overwrite)
        .to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);

    let updated = json!({
        "snippets": [
            {"id": "one", "command": "review", "description": "", "content": "Updated prompt."}
        ],
        "expectedRevision": 1
    });
    let response = test::call_service(
        &app,
        bearer(
            actix_web::http::Method::PUT,
            "/api/me/prompt-snippets",
            &owner_token,
        )
        .set_json(updated)
        .to_request(),
    )
    .await;
    let second: Value = test::read_body_json(response).await;
    assert_eq!(second["revision"], 2);
    let response = test::call_service(
        &app,
        bearer(
            actix_web::http::Method::GET,
            "/api/me/prompt-snippets",
            &owner_token,
        )
        .to_request(),
    )
    .await;
    let read: Value = test::read_body_json(response).await;
    assert_eq!(read, second);

    state.store.close().await.unwrap();
    database
        .execute_unprepared(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .unwrap();
    database.close().await.unwrap();
}
