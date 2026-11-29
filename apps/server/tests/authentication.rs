//! Real PostgreSQL identity invariants and browser/desktop HTTP contracts.
use actix_web::{
    App,
    cookie::Cookie,
    http::{Method, StatusCode},
    test, web,
};
use deskfleet_server::{
    AppState,
    auth::config::{AuthConfig, MailConfig},
    config::ServerConfig,
    configure,
};
use sea_orm::{ConnectionTrait, DbBackend, Statement};
use serde_json::{Value, json};

#[path = "support/passkey_privacy.rs"]
mod passkey_privacy;
#[path = "support/resident_passkey.rs"]
mod resident_passkey;

fn request(method: Method, path: &str, csrf: &str, session: Option<&str>) -> test::TestRequest {
    let request = test::TestRequest::default()
        .method(method)
        .uri(path)
        .insert_header(("Origin", "http://localhost"))
        .insert_header(("X-CSRF-Token", csrf))
        .cookie(Cookie::new("deskfleet_csrf", csrf.to_owned()));
    if let Some(session) = session {
        request.cookie(Cookie::new("deskfleet_session", session.to_owned()))
    } else {
        request
    }
}
fn mail_token(directory: &std::path::Path, subject: &str) -> String {
    let mail = std::fs::read_dir(directory)
        .unwrap()
        .filter_map(|entry| std::fs::read_to_string(entry.ok()?.path()).ok())
        .find(|mail| mail.contains(subject))
        .expect("mail delivered to local sink");
    let decoded = mail
        .replace("=3D", "=")
        .replace("=\r\n", "")
        .replace("=\n", "");
    decoded
        .split("#token=")
        .nth(1)
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .to_owned()
}
#[actix_web::test]
#[ignore = "requires real PostgreSQL TEST_DATABASE_URL"]
async fn mailbox_proof_cookies_csrf_recovery_desktop_and_disable() {
    let database_url = std::env::var("TEST_DATABASE_URL").unwrap();
    let directory =
        std::env::temp_dir().join(format!("deskfleet-auth-test-{}", uuid::Uuid::new_v4()));
    let mut auth = AuthConfig::development("http://localhost");
    auth.mail = MailConfig::Local {
        directory: directory.clone(),
    };
    let state = web::Data::new(
        AppState::new(ServerConfig {
            bind_addrs: vec!["127.0.0.1:0".parse().unwrap()],
            database_url,
            public_url: "http://localhost".into(),
            web_origins: vec!["http://localhost".into()],
            auth,
            billing: Default::default(),
            github_app: None,
            stun_urls: vec![],
            turn_urls: vec![],
            turn_secret: None,
            turn_usage_redis_url: None,
        })
        .await
        .unwrap(),
    );
    let app = test::init_service(App::new().app_data(state.clone()).configure(configure)).await;
    let config: Value = test::call_and_read_body_json(
        &app,
        test::TestRequest::get()
            .uri("/api/auth/config")
            .to_request(),
    )
    .await;
    let csrf = config["csrfToken"].as_str().unwrap();
    let email = format!("owned-{}@example.test", uuid::Uuid::new_v4());
    let response = test::call_service(
        &app,
        request(Method::POST, "/api/auth/register", csrf, None)
            .set_json(json!({"email":email}))
            .to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert!(
        state
            .store
            .password_credentials(&email)
            .await
            .unwrap()
            .is_none(),
        "registration does not attach any unverified credential"
    );
    let token = mail_token(&directory, "Verify your DeskFleet email");
    let response=test::call_service(&app,request(Method::POST,"/api/auth/verify",csrf,None).set_json(json!({"token":token,"name":"Verified owner","password":"A distinctive initial password 738"})).to_request()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let session_cookie = response
        .response()
        .cookies()
        .find(|c| c.name() == "deskfleet_session")
        .unwrap();
    assert_eq!(session_cookie.http_only(), Some(true));
    assert_eq!(
        session_cookie.same_site(),
        Some(actix_web::cookie::SameSite::Lax)
    );
    let session = session_cookie.value().to_owned();
    let body: Value = test::read_body_json(response).await;
    assert!(body.get("token").is_none());
    let user_id = body["user"]["id"].as_str().unwrap().to_owned();
    let csrf = body["csrfToken"].as_str().unwrap().to_owned();
    let credentials = state
        .store
        .password_credentials(&email)
        .await
        .unwrap()
        .unwrap();
    assert!(
        credentials["passwordHash"]
            .as_str()
            .unwrap()
            .starts_with("$argon2id$")
    );
    for (address, secret) in [
        (email.as_str(), "definitely-not-the-password"),
        (
            "missing-account@example.test",
            "A distinctive initial password 738",
        ),
    ] {
        let rejected = test::call_service(
            &app,
            request(Method::POST, "/api/auth/login", &csrf, None)
                .set_json(json!({"email":address,"password":secret}))
                .to_request(),
        )
        .await;
        assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);
        let failure: Value = test::read_body_json(rejected).await;
        assert_eq!(
            failure,
            json!({"error":{"code":"invalid_credentials","message":"Wrong username or password."}})
        );
    }
    let replay=test::call_service(&app,request(Method::POST,"/api/auth/verify",&csrf,None).set_json(json!({"token":token,"name":"Intruder","password":"A distinctive attacker password 738"})).to_request()).await;
    assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    let missing_csrf = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/api/teams")
            .cookie(Cookie::new("deskfleet_session", session.clone()))
            .set_json(json!({"name":"Forbidden"}))
            .to_request(),
    )
    .await;
    assert_eq!(missing_csrf.status(), StatusCode::FORBIDDEN);
    let evil_origin = test::call_service(
        &app,
        request(Method::POST, "/api/teams", &csrf, Some(&session))
            .insert_header(("Origin", "https://evil.test"))
            .set_json(json!({"name":"Forbidden"}))
            .to_request(),
    )
    .await;
    assert_eq!(evil_origin.status(), StatusCode::FORBIDDEN);
    let sessions: Value = test::call_and_read_body_json(
        &app,
        request(Method::GET, "/api/auth/sessions", &csrf, Some(&session)).to_request(),
    )
    .await;
    assert_eq!(sessions.as_array().unwrap().len(), 1);
    // Exercise real WebAuthn signatures with a software authenticator. Its
    // test-only UV flag stands in for successful platform user verification.
    let mut authenticator = resident_passkey::ResidentPasskey::new();
    let options: Value = test::call_and_read_body_json(
        &app,
        request(
            Method::POST,
            "/api/auth/passkeys/register/options",
            &csrf,
            Some(&session),
        )
        .to_request(),
    )
    .await;
    let credential = authenticator
        .do_registration(
            url::Url::parse("http://localhost").unwrap(),
            serde_json::from_value(json!({"publicKey":options["publicKey"]})).unwrap(),
        )
        .unwrap();
    let registered=test::call_service(&app,request(Method::POST,"/api/auth/passkeys/register",&csrf,Some(&session)).set_json(json!({"ceremonyId":options["ceremonyId"],"credential":credential,"name":"Software test passkey"})).to_request()).await;
    assert_eq!(registered.status(), StatusCode::CREATED);
    let replay = test::call_service(
        &app,
        request(
            Method::POST,
            "/api/auth/passkeys/register",
            &csrf,
            Some(&session),
        )
        .set_json(
            json!({"ceremonyId":options["ceremonyId"],"credential":credential,"name":"Replay"}),
        )
        .to_request(),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    let options: Value = test::call_and_read_body_json(
        &app,
        request(
            Method::POST,
            "/api/auth/passkeys/login/options",
            &csrf,
            None,
        )
        .set_json(json!({"email":email}))
        .to_request(),
    )
    .await;
    let credential = authenticator
        .do_authentication(
            url::Url::parse("http://localhost:9999").unwrap(),
            serde_json::from_value(json!({"publicKey":options["publicKey"]})).unwrap(),
        )
        .unwrap();
    let wrong_origin = test::call_service(
        &app,
        request(Method::POST, "/api/auth/passkeys/login", &csrf, None)
            .set_json(json!({"ceremonyId":options["ceremonyId"],"credential":credential}))
            .to_request(),
    )
    .await;
    assert_eq!(wrong_origin.status(), StatusCode::UNAUTHORIZED);
    let options: Value = test::call_and_read_body_json(
        &app,
        request(
            Method::POST,
            "/api/auth/passkeys/login/options",
            &csrf,
            None,
        )
        .set_json(json!({"email":email}))
        .to_request(),
    )
    .await;
    let credential = authenticator
        .do_authentication(
            url::Url::parse("http://localhost").unwrap(),
            serde_json::from_value(json!({"publicKey":options["publicKey"]})).unwrap(),
        )
        .unwrap();
    let passkey_login = test::call_service(
        &app,
        request(Method::POST, "/api/auth/passkeys/login", &csrf, None)
            .set_json(json!({"ceremonyId":options["ceremonyId"],"credential":credential}))
            .to_request(),
    )
    .await;
    assert_eq!(passkey_login.status(), StatusCode::OK);
    let replay = test::call_service(
        &app,
        request(Method::POST, "/api/auth/passkeys/login", &csrf, None)
            .set_json(json!({"ceremonyId":options["ceremonyId"],"credential":credential}))
            .to_request(),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    // Existing browser flow still creates a proof-bound native credential.
    let start: Value = test::call_and_read_body_json(
        &app,
        test::TestRequest::post()
            .uri("/api/auth/start")
            .set_json(json!({"returnTo":"http://127.0.0.1:41837/auth/callback"}))
            .to_request(),
    )
    .await;
    let url = url::Url::parse(start["authorizationUrl"].as_str().unwrap()).unwrap();
    let attempt = url
        .query_pairs()
        .find(|(key, _)| key == "attempt")
        .unwrap()
        .1
        .to_string();
    let complete: Value = test::call_and_read_body_json(
        &app,
        request(
            Method::POST,
            "/api/auth/desktop/complete",
            &csrf,
            Some(&session),
        )
        .set_json(json!({"attempt":attempt}))
        .to_request(),
    )
    .await;
    let callback = url::Url::parse(complete["returnTo"].as_str().unwrap()).unwrap();
    let code = callback
        .fragment()
        .unwrap()
        .strip_prefix("loginCode=")
        .unwrap();
    let wrong = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/api/auth/exchange")
            .set_json(json!({"code":code,"loginVerifier":"wrong"}))
            .to_request(),
    )
    .await;
    assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
    let native: Value = test::call_and_read_body_json(
        &app,
        test::TestRequest::post()
            .uri("/api/auth/exchange")
            .set_json(json!({"code":code,"loginVerifier":start["loginVerifier"]}))
            .to_request(),
    )
    .await;
    assert!(
        state
            .store
            .authenticate(native["token"].as_str().unwrap())
            .await
            .is_ok()
    );
    let replay = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/api/auth/exchange")
            .set_json(json!({"code":code,"loginVerifier":start["loginVerifier"]}))
            .to_request(),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    // Recovery is purpose-bound and revokes both browser and native sessions.
    let unknown = test::call_service(
        &app,
        request(Method::POST, "/api/auth/recovery", &csrf, None)
            .set_json(json!({"email":"absent@example.test"}))
            .to_request(),
    )
    .await;
    let known = test::call_service(
        &app,
        request(Method::POST, "/api/auth/recovery", &csrf, None)
            .set_json(json!({"email":email}))
            .to_request(),
    )
    .await;
    assert_eq!(unknown.status(), known.status());
    assert_eq!(known.status(), StatusCode::ACCEPTED);
    let reset = mail_token(&directory, "Reset your DeskFleet password");
    let result = test::call_service(
        &app,
        request(Method::POST, "/api/auth/recovery/complete", &csrf, None)
            .set_json(json!({"token":reset,"password":"A replacement secret password 902"}))
            .to_request(),
    )
    .await;
    assert_eq!(result.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        state.store.passkeys(&user_id).await.unwrap().len(),
        1,
        "ordinary password recovery retains Passkeys"
    );
    assert!(state.store.authenticate(&session).await.is_err());
    assert!(
        state
            .store
            .authenticate(native["token"].as_str().unwrap())
            .await
            .is_err()
    );
    let replay = test::call_service(
        &app,
        request(Method::POST, "/api/auth/recovery/complete", &csrf, None)
            .set_json(json!({"token":reset,"password":"Another replacement password 901"}))
            .to_request(),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    let login = test::call_service(
        &app,
        request(Method::POST, "/api/auth/login", &csrf, None)
            .set_json(json!({"email":email,"password":"A replacement secret password 902"}))
            .to_request(),
    )
    .await;
    assert_eq!(login.status(), StatusCode::OK);
    let fresh = login
        .response()
        .cookies()
        .find(|c| c.name() == "deskfleet_session")
        .unwrap()
        .value()
        .to_owned();
    // Changing email proves the new mailbox, preserves the user ID, and revokes sessions.
    let new_email = format!("changed-{}@example.test", uuid::Uuid::new_v4());
    let change = test::call_service(
        &app,
        request(Method::POST, "/api/auth/email", &csrf, Some(&fresh))
            .set_json(json!({"email":new_email}))
            .to_request(),
    )
    .await;
    assert_eq!(change.status(), StatusCode::ACCEPTED);
    assert_eq!(
        state
            .store
            .account(&user_id)
            .await
            .unwrap()
            .email
            .as_deref(),
        Some(email.as_str())
    );
    let proof = mail_token(&directory, "Verify your new DeskFleet email");
    let verified = test::call_service(
        &app,
        request(Method::POST, "/api/auth/email/verify", &csrf, Some(&fresh))
            .set_json(json!({"token":proof}))
            .to_request(),
    )
    .await;
    assert_eq!(verified.status(), StatusCode::NO_CONTENT);
    assert!(state.store.authenticate(&fresh).await.is_err());
    assert_eq!(
        state
            .store
            .account(&user_id)
            .await
            .unwrap()
            .email
            .as_deref(),
        Some(new_email.as_str())
    );
    assert!(
        state
            .store
            .password_credentials(&email)
            .await
            .unwrap()
            .is_none()
    );
    let login = test::call_service(
        &app,
        request(Method::POST, "/api/auth/login", &csrf, None)
            .set_json(json!({"email":new_email,"password":"A replacement secret password 902"}))
            .to_request(),
    )
    .await;
    assert_eq!(login.status(), StatusCode::OK);
    let fresh = login
        .response()
        .cookies()
        .find(|c| c.name() == "deskfleet_session")
        .unwrap()
        .value()
        .to_owned();
    let changed = test::call_service(
        &app,
        request(Method::POST, "/api/auth/password", &csrf, Some(&fresh))
            .set_json(json!({"password":"Another deliberately chosen password 842"}))
            .to_request(),
    )
    .await;
    assert_eq!(changed.status(), StatusCode::NO_CONTENT);
    assert!(state.store.authenticate(&fresh).await.is_err());
    let login = test::call_service(
        &app,
        request(Method::POST, "/api/auth/login", &csrf, None)
            .set_json(
                json!({"email":new_email,"password":"Another deliberately chosen password 842"}),
            )
            .to_request(),
    )
    .await;
    assert_eq!(login.status(), StatusCode::OK);
    let fresh = login
        .response()
        .cookies()
        .find(|c| c.name() == "deskfleet_session")
        .unwrap()
        .value()
        .to_owned();
    // Revoking every session also invalidates a native approval not yet exchanged.
    let pending_code = state
        .store
        .new_login_code_for_session(
            &user_id,
            &state.store.authenticate(&fresh).await.unwrap().id,
            &deskfleet_control_store::secret_hash("pending-native-verifier"),
        )
        .await
        .unwrap();
    let revoked = test::call_service(
        &app,
        request(
            Method::POST,
            "/api/auth/sessions/revoke-all",
            &csrf,
            Some(&fresh),
        )
        .to_request(),
    )
    .await;
    assert_eq!(revoked.status(), StatusCode::NO_CONTENT);
    assert!(
        state
            .store
            .exchange_login_code(&pending_code, "pending-native-verifier")
            .await
            .is_err()
    );
    let login = test::call_service(
        &app,
        request(Method::POST, "/api/auth/login", &csrf, None)
            .set_json(
                json!({"email":new_email,"password":"Another deliberately chosen password 842"}),
            )
            .to_request(),
    )
    .await;
    assert_eq!(login.status(), StatusCode::OK);
    let fresh = login
        .response()
        .cookies()
        .find(|c| c.name() == "deskfleet_session")
        .unwrap()
        .value()
        .to_owned();
    // Operator grant is explicit; account disable is persisted before denial.
    let admin = state
        .store
        .verified_user(
            &format!("admin-{}@example.test", uuid::Uuid::new_v4()),
            "Operator",
        )
        .await
        .unwrap();
    state.store.grant_site_admin(&admin.id).await.unwrap();
    let admin_session = state.store.new_session(&admin.id).await.unwrap();
    let team = state
        .store
        .create_team(&user_id, "Delegated work")
        .await
        .unwrap();
    let (machine, machine_token) = state
        .store
        .enroll(
            &user_id,
            &team.id,
            "Retained Machine",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &deskfleet_control_store::secret(),
        )
        .await
        .unwrap();
    let delegated = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/api/daemon/authorize-delegation")
            .insert_header(("Authorization", format!("Bearer {machine_token}")))
            .set_json(json!({"userId":user_id}))
            .to_request(),
    )
    .await;
    assert_eq!(delegated.status(), StatusCode::OK);
    let disabled = test::call_service(
        &app,
        test::TestRequest::patch()
            .uri(&format!("/api/admin/users/{user_id}/disabled"))
            .insert_header((
                "Authorization",
                format!("Bearer {}", admin_session["token"].as_str().unwrap()),
            ))
            .set_json(json!({"disabled":true}))
            .to_request(),
    )
    .await;
    assert_eq!(disabled.status(), StatusCode::NO_CONTENT);
    assert!(state.store.authenticate(&fresh).await.is_err());
    assert!(state.store.new_session(&user_id).await.is_err());
    let delegated = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/api/daemon/authorize-delegation")
            .insert_header(("Authorization", format!("Bearer {machine_token}")))
            .set_json(json!({"userId":user_id}))
            .to_request(),
    )
    .await;
    assert_eq!(
        delegated.status(),
        StatusCode::FORBIDDEN,
        "disabled users cannot start later scheduled or delegated work"
    );
    assert_eq!(
        state
            .store
            .authenticate_machine(&machine_token)
            .await
            .unwrap()
            .machine
            .id,
        machine.id,
        "account disablement preserves independent Machine registration"
    );
    let registration = test::call_service(
        &app,
        test::TestRequest::patch()
            .uri("/api/auth/registration")
            .insert_header((
                "Authorization",
                format!("Bearer {}", admin_session["token"].as_str().unwrap()),
            ))
            .set_json(json!({"enabled":false}))
            .to_request(),
    )
    .await;
    assert_eq!(registration.status(), StatusCode::NO_CONTENT);
    let closed = test::call_service(
        &app,
        request(Method::POST, "/api/auth/register", &csrf, None)
            .set_json(json!({"email":"closed@example.test"}))
            .to_request(),
    )
    .await;
    assert_eq!(closed.status(), StatusCode::FORBIDDEN);
    state
        .store
        .set_registration_enabled(&admin.id, true)
        .await
        .unwrap();
    // Expired proofs do not grant identities even with a valid stored digest.
    let expired = state
        .store
        .issue_identity_challenge("registration", None, "expired@example.test", json!({}), -1)
        .await
        .unwrap();
    assert!(
        state
            .store
            .verify_registration(&expired, "Expired", "hash")
            .await
            .is_err()
    );
    // Recent authentication is enforced for credential management.
    state
        .store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "UPDATE cp_login_sessions SET authenticated_at=0 WHERE user_id=$1",
            [admin.id.into()],
        ))
        .await
        .unwrap();
    let stale = test::call_service(
        &app,
        test::TestRequest::patch()
            .uri("/api/auth/registration")
            .insert_header((
                "Authorization",
                format!("Bearer {}", admin_session["token"].as_str().unwrap()),
            ))
            .set_json(json!({"enabled":false}))
            .to_request(),
    )
    .await;
    assert_eq!(stale.status(), StatusCode::FORBIDDEN);
    std::fs::remove_dir_all(directory).unwrap();
}

#[actix_web::test]
#[ignore = "requires real PostgreSQL TEST_DATABASE_URL"]
async fn active_sessions_renew_on_sliding_window() {
    let database_url = std::env::var("TEST_DATABASE_URL").unwrap();
    let directory =
        std::env::temp_dir().join(format!("deskfleet-auth-renew-{}", uuid::Uuid::new_v4()));
    let mut auth = AuthConfig::development("http://localhost");
    auth.mail = MailConfig::Local {
        directory: directory.clone(),
    };
    let state = web::Data::new(
        AppState::new(ServerConfig {
            bind_addrs: vec!["127.0.0.1:0".parse().unwrap()],
            database_url,
            public_url: "http://localhost".into(),
            web_origins: vec!["http://localhost".into()],
            auth,
            billing: Default::default(),
            github_app: None,
            stun_urls: vec![],
            turn_urls: vec![],
            turn_secret: None,
            turn_usage_redis_url: None,
        })
        .await
        .unwrap(),
    );
    let app = test::init_service(App::new().app_data(state.clone()).configure(configure)).await;

    let user = state
        .store
        .verified_user(
            &format!("sliding-{}@example.test", uuid::Uuid::new_v4()),
            "Sliding User",
        )
        .await
        .unwrap();
    let created = state.store.new_session(&user.id).await.unwrap();
    let session_id = created["sessionId"].as_str().unwrap().to_owned();
    let token = created["token"].as_str().unwrap().to_owned();
    let csrf = deskfleet_control_store::secret();

    let read_expiry = |id: String| {
        let store = state.store.clone();
        async move {
            let row = store
                .database()
                .query_one_raw(Statement::from_sql_and_values(
                    DbBackend::Postgres,
                    "SELECT expires_at, authenticated_at FROM cp_login_sessions WHERE id=$1",
                    [id.into()],
                ))
                .await
                .unwrap()
                .unwrap();
            (
                row.try_get::<i64>("", "expires_at").unwrap(),
                row.try_get::<i64>("", "authenticated_at").unwrap(),
            )
        }
    };
    let set_session_times = |id: String, expires_at: i64, authenticated_at: Option<i64>| {
        let store = state.store.clone();
        async move {
            if let Some(authenticated_at) = authenticated_at {
                store
                    .database()
                    .execute_raw(Statement::from_sql_and_values(
                        DbBackend::Postgres,
                        "UPDATE cp_login_sessions SET expires_at=$2, authenticated_at=$3 WHERE id=$1",
                        [id.into(), expires_at.into(), authenticated_at.into()],
                    ))
                    .await
                    .unwrap();
            } else {
                store
                    .database()
                    .execute_raw(Statement::from_sql_and_values(
                        DbBackend::Postgres,
                        "UPDATE cp_login_sessions SET expires_at=$2 WHERE id=$1",
                        [id.into(), expires_at.into()],
                    ))
                    .await
                    .unwrap();
            }
        }
    };

    let (initial_expires, _) = read_expiry(session_id.clone()).await;

    // A fresh session does not trigger redundant writes or Set-Cookie headers on normal routes.
    let fresh = test::call_service(
        &app,
        request(Method::GET, "/api/teams", &csrf, Some(&token)).to_request(),
    )
    .await;
    assert_eq!(fresh.status(), StatusCode::OK);
    assert!(
        fresh
            .response()
            .cookies()
            .all(|c| c.name() != "deskfleet_session")
    );
    assert_eq!(read_expiry(session_id.clone()).await.0, initial_expires);

    // Aging the session past the 24-hour HTTP renewal interval extends expires_at and refreshes
    // the browser cookies without refreshing authenticated_at (recent authentication).
    let day_ms = 24 * 60 * 60 * 1000_i64;
    let aged_expires = deskfleet_control_store::now_ms() + 28 * day_ms;
    set_session_times(session_id.clone(), aged_expires, Some(0)).await;

    let renewed = test::call_service(
        &app,
        request(Method::GET, "/api/teams", &csrf, Some(&token)).to_request(),
    )
    .await;
    assert_eq!(renewed.status(), StatusCode::OK);
    let renewed_cookie = renewed
        .response()
        .cookies()
        .find(|c| c.name() == "deskfleet_session")
        .expect("renewed session must refresh HttpOnly session cookie");
    assert_eq!(renewed_cookie.value(), token);
    assert_eq!(
        renewed_cookie.max_age(),
        Some(actix_web::cookie::time::Duration::days(
            deskfleet_control_store::LOGIN_SESSION_LIFETIME_DAYS
        ))
    );
    assert_eq!(renewed_cookie.http_only(), Some(true));
    assert_eq!(
        renewed
            .headers()
            .get(actix_web::http::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let (after_http_renew, after_http_auth) = read_expiry(session_id.clone()).await;
    assert!(
        after_http_renew > aged_expires + day_ms,
        "HTTP activity extends expires_at toward a fresh 30-day window"
    );
    assert_eq!(
        after_http_auth, 0,
        "sliding renewal must not extend recent-authentication timestamp"
    );
    assert!(
        !state
            .store
            .recent_authentication(&session_id)
            .await
            .unwrap()
    );

    // Immediately following requests are throttled and do not re-emit the cookie.
    let throttled = test::call_service(
        &app,
        request(Method::GET, "/api/teams", &csrf, Some(&token)).to_request(),
    )
    .await;
    assert_eq!(throttled.status(), StatusCode::OK);
    assert!(
        throttled
            .response()
            .cookies()
            .all(|c| c.name() != "deskfleet_session")
    );

    // Delegated lookups do not renew interactive user sessions.
    let delegated_expires = deskfleet_control_store::now_ms() + 20 * day_ms;
    set_session_times(session_id.clone(), delegated_expires, None).await;
    let delegated = state.store.delegated_login(&session_id).await.unwrap();
    assert!(!delegated.renewed);
    assert_eq!(read_expiry(session_id.clone()).await.0, delegated_expires);

    // Long-lived client sockets wait 48 hours so HTTP requests refresh browser cookies first,
    // then extend expiry to keep idle sockets signed in.
    let socket_early = deskfleet_control_store::now_ms() + 28 * day_ms + (day_ms / 2);
    set_session_times(session_id.clone(), socket_early, None).await;
    assert!(state.store.keep_session_active(&session_id).await.unwrap());
    assert_eq!(read_expiry(session_id.clone()).await.0, socket_early);

    let socket_due = deskfleet_control_store::now_ms() + 27 * day_ms;
    set_session_times(session_id.clone(), socket_due, None).await;
    assert!(state.store.keep_session_active(&session_id).await.unwrap());
    let (after_socket_renew, _) = read_expiry(session_id.clone()).await;
    assert!(
        after_socket_renew > socket_due + 2 * day_ms,
        "active client sockets extend expiry once past the 48-hour threshold"
    );

    // /api/me always synchronizes browser cookies with the extended server deadline, even when
    // the DB was already renewed by a WebSocket heartbeat.
    let me_cookie_resp = test::call_service(
        &app,
        request(Method::GET, "/api/me", &csrf, Some(&token)).to_request(),
    )
    .await;
    assert_eq!(me_cookie_resp.status(), StatusCode::OK);
    let synced_cookies: Vec<_> = me_cookie_resp
        .response()
        .cookies()
        .filter(|c| c.name() == "deskfleet_session")
        .collect();
    assert_eq!(synced_cookies.len(), 1);
    assert_eq!(synced_cookies[0].value(), token);
    assert!(
        synced_cookies[0].max_age().unwrap().whole_days() >= 29,
        "browser cookie max-age reflects the socket-extended expiry"
    );

    // Bearer-authenticated /api/me never emits a browser session cookie.
    let me_bearer_resp = test::call_service(
        &app,
        test::TestRequest::get()
            .uri("/api/me")
            .insert_header(("Authorization", format!("Bearer {token}")))
            .to_request(),
    )
    .await;
    assert_eq!(me_bearer_resp.status(), StatusCode::OK);
    assert!(
        me_bearer_resp
            .response()
            .cookies()
            .all(|c| c.name() != "deskfleet_session")
    );

    // Logout on an aged session still clears the browser cookie and revokes the session.
    set_session_times(
        session_id.clone(),
        deskfleet_control_store::now_ms() + 10 * day_ms,
        None,
    )
    .await;
    let logout_resp = test::call_service(
        &app,
        request(Method::POST, "/api/auth/logout", &csrf, Some(&token)).to_request(),
    )
    .await;
    assert_eq!(logout_resp.status(), StatusCode::NO_CONTENT);
    let cleared_cookies: Vec<_> = logout_resp
        .response()
        .cookies()
        .filter(|c| c.name() == "deskfleet_session")
        .collect();
    assert_eq!(cleared_cookies.len(), 1);
    assert_eq!(cleared_cookies[0].value(), "");
    assert_eq!(
        cleared_cookies[0].max_age(),
        Some(actix_web::cookie::time::Duration::ZERO)
    );
    assert!(state.store.authenticate(&token).await.is_err());
    assert!(!state.store.keep_session_active(&session_id).await.unwrap());

    // An already-expired session is never revived by HTTP or socket checks.
    let expired_session = state.store.new_session(&user.id).await.unwrap();
    let expired_id = expired_session["sessionId"].as_str().unwrap().to_owned();
    let expired_token = expired_session["token"].as_str().unwrap().to_owned();
    let past = deskfleet_control_store::now_ms() - 1_000;
    set_session_times(expired_id.clone(), past, None).await;
    assert!(state.store.authenticate(&expired_token).await.is_err());
    assert!(!state.store.keep_session_active(&expired_id).await.unwrap());
    assert_eq!(read_expiry(expired_id).await.0, past);

    let _ = std::fs::remove_dir_all(directory);
}
