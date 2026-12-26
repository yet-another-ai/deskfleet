//! Branch PR reads require the user's App opt-in and keep refresh credentials central.
use actix_web::{App, HttpRequest, HttpResponse, HttpServer, http::StatusCode, test, web};
use deskfleet_control_store::{GithubAppGrant, now_ms};
use deskfleet_server::{
    AppState, auth::config::AuthConfig, config::ServerConfig, configure,
    github_app::GithubAppConfig,
};
use hmac::{Hmac, KeyInit, Mac};
use sea_orm::{ConnectionTrait, Database};
use serde_json::{Value, json};
use sha2::Sha256;
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

fn request(token: &str, branch: &str) -> test::TestRequest {
    let mut url = url::Url::parse("http://localhost/api/integrations/github/pull-request").unwrap();
    url.query_pairs_mut()
        .append_pair("owner", "upstream")
        .append_pair("repo", "project")
        .append_pair("branch", branch)
        .append_pair("headOwner", "octocat");
    test::TestRequest::get()
        .uri(&format!("{}?{}", url.path(), url.query().unwrap()))
        .insert_header(("Authorization", format!("Bearer {token}")))
}

fn daemon_request(token: &str, user_id: &str) -> test::TestRequest {
    test::TestRequest::post()
        .uri("/api/daemon/github/pull-request")
        .insert_header(("Authorization", format!("Bearer {token}")))
        .set_json(json!({"userId":user_id,"query":{
            "owner":"upstream","repo":"project","branch":"merged","headOwner":"octocat"
        }}))
}

fn list_request(token: &str, query: &str) -> test::TestRequest {
    test::TestRequest::get()
        .uri(&format!(
            "/api/integrations/github/repository-items?owner=upstream&repo=project&{query}"
        ))
        .insert_header(("Authorization", format!("Bearer {token}")))
}

async fn github_items(req: HttpRequest, body: web::Json<Value>) -> HttpResponse {
    assert_eq!(
        req.headers().get("authorization").unwrap(),
        "Bearer ghu_fixture"
    );
    let vars = &body["variables"];
    assert_eq!(vars["owner"], "upstream");
    assert_eq!(vars["repo"], "project");
    let cursor = vars["cursor"].as_str();
    if cursor == Some("denied") {
        return HttpResponse::Ok().json(
            json!({"data":{"repository":null},"errors":[{"type":"FORBIDDEN","message":"private"}]}),
        );
    }
    let (number, state, next) = match (body["operationName"].as_str().unwrap(), cursor) {
        ("RepositoryIssues", None) if vars["states"] == json!(["OPEN"]) => {
            (77, "OPEN", Some("issue+cursor"))
        }
        ("RepositoryIssues", Some("issue+cursor")) => {
            assert_eq!(vars["states"], json!(["OPEN"]));
            (75, "OPEN", None)
        }
        ("RepositoryIssues", None) => {
            assert_eq!(vars["states"], json!(["OPEN", "CLOSED"]));
            (74, "CLOSED", None)
        }
        ("RepositoryPullRequests", None) if vars["states"] == json!(["OPEN"]) => (79, "OPEN", None),
        ("RepositoryPullRequests", None) => {
            assert_eq!(vars["states"], json!(["OPEN", "CLOSED", "MERGED"]));
            (78, "MERGED", None)
        }
        _ => panic!("unexpected operation or cursor"),
    };
    HttpResponse::Ok().json(json!({"data":{"repository":{"items":{
        "nodes":[{"number":number,"title":"Title","body":"**Markdown**","state":state}],
        "pageInfo":{"hasNextPage":next.is_some(),"endCursor":next.unwrap_or("last-item")}
    }}}}))
}

fn grant(expired: bool) -> GithubAppGrant {
    GithubAppGrant {
        subject: "1234".into(),
        login: "octocat".into(),
        access_token: "ghu_fixture".into(),
        expires_at: Some(now_ms() + if expired { -1000 } else { 60_000 }),
        refresh_token: Some("ghr_fixture".into()),
        refresh_expires_at: Some(now_ms() + 60_000),
    }
}

#[actix_web::test]
#[ignore = "requires real PostgreSQL TEST_DATABASE_URL"]
async fn reads_branch_prs_with_opt_in_and_serializes_token_refresh() {
    let database_url = std::env::var("TEST_DATABASE_URL").unwrap();
    let database = Database::connect(&database_url).await.unwrap();
    let schema = format!("github_pr_{}", uuid::Uuid::new_v4().simple());
    database
        .execute_unprepared(&format!("CREATE SCHEMA {schema}"))
        .await
        .unwrap();
    let separator = if database_url.contains('?') { '&' } else { '?' };
    let scoped_url = format!("{database_url}{separator}options=-csearch_path%3D{schema}");
    let refresh_calls = Arc::new(AtomicUsize::new(0));
    let pull_calls = Arc::new(AtomicUsize::new(0));
    let counters = (refresh_calls.clone(), pull_calls.clone());
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let mock = HttpServer::new(move || {
        let refresh_calls = counters.0.clone();
        let pull_calls = counters.1.clone();
        App::new()
            .route("/token", web::post().to(move |body: web::Form<HashMap<String, String>>| {
                let calls = refresh_calls.clone();
                async move {
                    assert_eq!(body.get("client_id").unwrap(), "app-client");
                    assert_eq!(body.get("client_secret").unwrap(), "app-secret");
                    assert_eq!(body.get("grant_type").unwrap(), "refresh_token");
                    let refresh = body.get("refresh_token").unwrap().as_str();
                    if refresh == "ghr_revoked" {
                        return HttpResponse::Ok().json(json!({
                            "error": "bad_refresh_token",
                            "error_description": "ghr_revoked must stay private"
                        }));
                    }
                    assert_eq!(refresh, "ghr_fixture");
                    assert_eq!(calls.fetch_add(1, Ordering::SeqCst), 0, "refresh tokens are single use");
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    HttpResponse::Ok().json(json!({"access_token":"ghu_rotated", "token_type":"bearer",
                        "expires_in":28800, "refresh_token":"ghr_rotated", "refresh_token_expires_in":15897600}))
                }
            }))
            .route("/repos/upstream/project/pulls", web::get().to(move |req: HttpRequest, query: web::Query<HashMap<String,String>>| {
                let calls = pull_calls.clone();
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    let auth = req.headers().get("authorization").unwrap().to_str().unwrap();
                    assert!(auth == "Bearer ghu_fixture" || auth == "Bearer ghu_rotated");
                    assert_eq!(query.get("state").unwrap(), "all");
                    assert_eq!(query.get("sort").unwrap(), "updated");
                    assert_eq!(query.get("direction").unwrap(), "desc");
                    assert_eq!(query.get("per_page").unwrap(), "20");
                    let head = query.get("head").unwrap().strip_prefix("octocat:").unwrap();
                    match head {
                        "inaccessible" => {
                            return HttpResponse::Forbidden()
                                .json(json!({"message":"ghu_fixture must stay private"}));
                        }
                        "missing" => {
                            return HttpResponse::NotFound()
                                .json(json!({"message":"ghu_fixture must stay private"}));
                        }
                        "moved" => {
                            return HttpResponse::MovedPermanently()
                                .insert_header(("Location", "https://api.github.com/repositories/1/pulls"))
                                .finish();
                        }
                        "unauthorized" => {
                            return HttpResponse::Unauthorized()
                                .json(json!({"message":"ghu_fixture must stay private"}));
                        }
                        "rate-limited" => {
                            return HttpResponse::Forbidden()
                                .insert_header(("X-RateLimit-Remaining", "0"))
                                .json(json!({"message":"ghu_fixture must stay private"}));
                        }
                        "failure" => {
                            return HttpResponse::ServiceUnavailable()
                                .json(json!({"message":"ghu_fixture must stay private"}));
                        }
                        _ => {}
                    }
                    let closed = head == "merged" || head == "closed";
                    if head == "none" {
                        return HttpResponse::Ok().json(json!([]));
                    }
                    let mut items = vec![json!({
                        "number": 78, "title":"Show PR state", "state": if closed { "closed" } else { "open" }, "draft": head == "draft",
                        "merged_at": if head == "merged" { Some("2026-10-30T00:00:00Z") } else { None },
                        "html_url":"javascript:untrusted-provider-url"
                    })];
                    if !closed {
                        items.insert(0, json!({"number": 12, "title": "Older closed PR", "state": "closed", "draft": false, "merged_at": null}));
                    }
                    HttpResponse::Ok().json(items)
                }
            }))
            .route("/graphql", web::post().to(github_items))
    }).listen(listener).unwrap().run();
    let mock_handle = mock.handle();
    actix_web::rt::spawn(mock);
    let config = ServerConfig {
        bind_addrs: vec!["127.0.0.1:0".parse().unwrap()],
        database_url: scoped_url,
        public_url: "http://localhost".into(),
        web_origins: vec!["http://localhost".into()],
        auth: AuthConfig::development("http://localhost"),
        github_app: Some(GithubAppConfig {
            slug: "fixture".into(),
            client_id: "app-client".into(),
            client_secret: "app-secret".into(),
            webhook_secret: Some("whsec_github_fixture".into()),
            callback_url: "http://localhost/api/integrations/github/callback".into(),
            token_url: format!("{origin}/token"),
            user_url: format!("{origin}/user"),
            api_url: origin,
        }),
        billing: Default::default(),
        stun_urls: vec![],
        turn_urls: vec![],
        turn_secret: None,
        turn_usage_redis_url: None,
        push: Default::default(),
    };
    let state = web::Data::new(AppState::new(config.clone()).await.unwrap());
    let user = state
        .store
        .verified_user("owner@example.test", "Owner")
        .await
        .unwrap();
    let other = state
        .store
        .verified_user("other@example.test", "Other")
        .await
        .unwrap();
    let session = state.store.new_session(&user.id).await.unwrap();
    let other_session = state.store.new_session(&other.id).await.unwrap();
    let token = session["token"].as_str().unwrap();
    let session_id = session["sessionId"].as_str().unwrap();
    let app = test::init_service(App::new().app_data(state.clone()).configure(configure)).await;
    let team = state.store.create_team(&user.id, "Cleanup").await.unwrap();
    let enrolled: Value = test::read_body_json(
        test::call_service(
            &app,
            test::TestRequest::post()
                .uri(&format!("/api/teams/{}/machines", team.id))
                .insert_header(("Authorization", format!("Bearer {token}")))
                .set_json(
                    json!({"name":"cleanup","identityToken":deskfleet_control_store::secret(),
                    "originId":uuid::Uuid::new_v4().to_string(),"localMachineId":"1"}),
                )
                .to_request(),
        )
        .await,
    )
    .await;
    let machine_token = enrolled["token"].as_str().unwrap();

    let response = test::call_service(
        &app,
        test::TestRequest::get()
            .uri("/api/integrations/github/pull-request?owner=upstream&repo=project&branch=open")
            .to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let response = test::call_service(&app, request(token, "open").to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response =
        test::call_service(&app, daemon_request(machine_token, &user.id).to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    state
        .store
        .save_github_app_grant(&user.id, session_id, "app-client", grant(false))
        .await
        .unwrap();
    let response = test::call_service(&app, request(token, "open").to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(pull_calls.load(Ordering::SeqCst), 0);
    let response = test::call_service(&app, list_request(token, "kind=issue").to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response =
        test::call_service(&app, daemon_request(machine_token, &user.id).to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(pull_calls.load(Ordering::SeqCst), 0);
    state
        .store
        .set_github_act_as_you(&user.id, "app-client", true)
        .await
        .unwrap();
    let response = test::call_service(
        &app,
        request(other_session["token"].as_str().unwrap(), "open").to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    for (query, kind, number, item_state, next) in [
        ("kind=issue", "issue", 77, "open", Some("issue+cursor")),
        (
            "kind=issue&cursor=issue%2Bcursor",
            "issue",
            75,
            "open",
            None,
        ),
        ("kind=issue&includeClosed=true", "issue", 74, "closed", None),
        (
            "kind=pullRequest&includeClosed=false",
            "pullRequest",
            79,
            "open",
            None,
        ),
        (
            "kind=pullRequest&includeClosed=true",
            "pullRequest",
            78,
            "merged",
            None,
        ),
    ] {
        let response = test::call_service(&app, list_request(token, query).to_request()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers().get("Cache-Control").unwrap(), "no-store");
        let path = if kind == "issue" { "issues" } else { "pull" };
        let expected = json!({
            "items":[{"kind":kind, "repository":"upstream/project", "number":number, "state":item_state,
                "title":"Title", "url":format!("https://github.com/upstream/project/{path}/{number}"), "body":"**Markdown**"}],
            "nextCursor":next,
        });
        assert_eq!(test::read_body_json::<Value, _>(response).await, expected);
    }
    let response = test::call_service(
        &app,
        list_request(token, "kind=issue&cursor=denied").to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let failure: Value = test::read_body_json(response).await;
    assert_eq!(failure["error"]["code"], "github_repository_inaccessible");

    let response = test::call_service(&app, daemon_request(token, &user.id).to_request()).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    state
        .store
        .save_github_app_grant(
            &other.id,
            other_session["sessionId"].as_str().unwrap(),
            "app-client",
            grant(false),
        )
        .await
        .unwrap();
    state
        .store
        .set_github_act_as_you(&other.id, "app-client", true)
        .await
        .unwrap();
    let previous = pull_calls.load(Ordering::SeqCst);
    let response =
        test::call_service(&app, daemon_request(machine_token, &other.id).to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(pull_calls.load(Ordering::SeqCst), previous);
    let response =
        test::call_service(&app, daemon_request(machine_token, &user.id).to_request()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = test::read_body_json(response).await;
    assert_eq!(body["pullRequest"]["state"], "merged");
    assert!(!body.to_string().contains("ghu_"));

    for (branch, expected) in [
        ("open", "open"),
        ("draft", "draft"),
        ("merged", "merged"),
        ("closed", "closed"),
        ("feat/a&state=closed", "open"),
    ] {
        let previous = pull_calls.load(Ordering::SeqCst);
        let response = test::call_service(&app, request(token, branch).to_request()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers().get("Cache-Control").unwrap(), "no-store");
        let body: Value = test::read_body_json(response).await;
        assert_eq!(body["pullRequest"]["state"], expected);
        assert_eq!(
            body["pullRequest"]["url"],
            "https://github.com/upstream/project/pull/78"
        );
        assert_eq!(pull_calls.load(Ordering::SeqCst) - previous, 1);
        assert!(!body.to_string().contains("ghu_"));
    }
    let settings: Value = test::read_body_json(
        test::call_service(
            &app,
            test::TestRequest::get()
                .uri("/api/integrations/github")
                .insert_header(("Authorization", format!("Bearer {token}")))
                .to_request(),
        )
        .await,
    )
    .await;
    assert_eq!(settings["webhooksConfigured"], true);
    let unsigned = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/api/integrations/github/webhook")
            .insert_header(("X-GitHub-Event", "ping"))
            .set_payload("{}")
            .to_request(),
    )
    .await;
    assert_eq!(unsigned.status(), StatusCode::BAD_REQUEST);
    let sign = |payload: &[u8]| {
        let mut mac = Hmac::<Sha256>::new_from_slice(b"whsec_github_fixture").unwrap();
        mac.update(payload);
        let hex: String = mac
            .finalize()
            .into_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        format!("sha256={hex}")
    };
    let ping = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/api/integrations/github/webhook")
            .insert_header(("X-GitHub-Event", "ping"))
            .insert_header(("X-Hub-Signature-256", sign(b"{}")))
            .set_payload("{}")
            .to_request(),
    )
    .await;
    assert_eq!(ping.status(), StatusCode::NO_CONTENT);
    state
        .store
        .save_catalog(
            enrolled["machine"]["id"].as_str().unwrap(),
            "1",
            json!({
                "machineId": "1",
                "githubBranches": [{
                    "sessionId": "30",
                    "repositories": [{
                        "repository": "Upstream/Project",
                        "headRepository": "Octocat/Project",
                        "branch": "open"
                    }]
                }]
            }),
            json!({}),
        )
        .await
        .unwrap();
    let matched = state
        .store
        .github_app_branch_user_ids("app-client", "upstream/project", "octocat", "open")
        .await
        .unwrap();
    assert_eq!(matched, vec![user.id.clone()]);
    let pr_payload = serde_json::to_vec(&json!({
        "action": "opened",
        "repository": { "name": "project", "owner": { "login": "upstream" } },
        "pull_request": { "head": { "ref": "open", "repo": { "owner": { "login": "octocat" } } } }
    }))
    .unwrap();
    let delivered = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/api/integrations/github/webhook")
            .insert_header(("X-GitHub-Event", "pull_request"))
            .insert_header(("X-Hub-Signature-256", sign(&pr_payload)))
            .set_payload(pr_payload)
            .to_request(),
    )
    .await;
    assert_eq!(delivered.status(), StatusCode::OK);
    let response = test::call_service(&app, request(token, "none").to_request()).await;
    let body: Value = test::read_body_json(response).await;
    assert_eq!(body, json!({"pullRequest":null}));
    for (branch, expected_status, expected_code) in [
        (
            "inaccessible",
            StatusCode::FORBIDDEN,
            "github_repository_inaccessible",
        ),
        (
            "missing",
            StatusCode::FORBIDDEN,
            "github_repository_inaccessible",
        ),
        (
            "moved",
            StatusCode::FORBIDDEN,
            "github_repository_inaccessible",
        ),
        ("unauthorized", StatusCode::FORBIDDEN, "forbidden"),
        (
            "rate-limited",
            StatusCode::BAD_GATEWAY,
            "github_unavailable",
        ),
        ("failure", StatusCode::BAD_GATEWAY, "github_unavailable"),
    ] {
        let response = test::call_service(&app, request(token, branch).to_request()).await;
        assert_eq!(response.status(), expected_status, "branch {branch}");
        let body: Value = test::read_body_json(response).await;
        assert_eq!(body["error"]["code"], expected_code, "branch {branch}");
        assert!(!body.to_string().contains("ghu_"));
    }
    assert_eq!(
        refresh_calls.load(Ordering::SeqCst),
        0,
        "valid access tokens need no refresh"
    );

    for query in [
        "owner=..&repo=project&branch=open",
        "owner=upstream&repo=..&branch=open",
        "owner=upstream&repo=project%2Fother&branch=open",
        "owner=upstream&repo=project&branch=",
        "owner=upstream&repo=project&branch=%0A",
    ] {
        let response = test::call_service(
            &app,
            test::TestRequest::get()
                .uri(&format!("/api/integrations/github/pull-request?{query}"))
                .insert_header(("Authorization", format!("Bearer {token}")))
                .to_request(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    state
        .store
        .save_github_app_grant(&user.id, session_id, "app-client", grant(true))
        .await
        .unwrap();
    state
        .store
        .set_github_act_as_you(&user.id, "app-client", true)
        .await
        .unwrap();
    let (first, second) = tokio::join!(
        test::call_service(&app, request(token, "open").to_request()),
        test::call_service(&app, request(token, "open").to_request()),
    );
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(second.status(), StatusCode::OK);
    assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);
    let access = state
        .store
        .github_app_access(&user.id, "app-client")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(access.tokens.access_token, "ghu_rotated");
    assert_eq!(access.tokens.refresh_token.as_deref(), Some("ghr_rotated"));
    access.finish(None).await.unwrap();
    assert!(
        state
            .store
            .github_app_status(&user.id, "app-client")
            .await
            .unwrap()
            .act_as_you
    );

    let mut revoked = grant(true);
    revoked.refresh_token = Some("ghr_revoked".into());
    state
        .store
        .save_github_app_grant(&user.id, session_id, "app-client", revoked)
        .await
        .unwrap();
    state
        .store
        .set_github_act_as_you(&user.id, "app-client", true)
        .await
        .unwrap();
    let response = test::call_service(&app, request(token, "open").to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let body: Value = test::read_body_json(response).await;
    assert_eq!(body["error"]["code"], "forbidden");
    assert!(!body.to_string().contains("ghr_"));

    state
        .store
        .set_github_act_as_you(&user.id, "app-client", false)
        .await
        .unwrap();
    let previous = pull_calls.load(Ordering::SeqCst);
    let response = test::call_service(&app, request(token, "open").to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(pull_calls.load(Ordering::SeqCst), previous);
    let response =
        test::call_service(&app, daemon_request(machine_token, &user.id).to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(pull_calls.load(Ordering::SeqCst), previous);
    assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);

    let mut config = config;
    config.github_app.as_mut().unwrap().client_id = "different-app".into();
    let changed = web::Data::new(AppState::new(config).await.unwrap());
    let changed_app =
        test::init_service(App::new().app_data(changed.clone()).configure(configure)).await;
    state
        .store
        .set_github_act_as_you(&user.id, "app-client", true)
        .await
        .unwrap();
    let response = test::call_service(&changed_app, request(token, "open").to_request()).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    mock_handle.stop(true).await;
    // Both AppStates start background queries against this schema.
    // Drain their pools before DROP SCHEMA takes exclusive table locks.
    state.store.close().await.unwrap();
    changed.store.close().await.unwrap();
    database
        .execute_unprepared(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .unwrap();
    database.close().await.unwrap();
}
