use crate::{AppState, config::ServerConfig, configure};
use actix_web::{App, http::StatusCode, test, web};
use deskfleet_control_store::{MachineRegistration, secret};
use deskfleet_protocol::control::ControlMessage;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

async fn enroll(
    state: &AppState,
    user: &str,
    team: &str,
    identity: &str,
) -> (MachineRegistration, String) {
    state
        .store
        .enroll(
            user,
            team,
            "MCP machine",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            identity,
        )
        .await
        .unwrap()
}

async fn responder(
    state: &AppState,
    machine: &MachineRegistration,
    permission: &'static str,
    allowed: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    let (send, mut receive) = crate::hub::outbox::testing::channel(32);
    let (shutdown, _shutdown_rx) = tokio::sync::watch::channel(None);
    state
        .hub
        .add_daemon(
            &machine.id,
            &machine.team_id,
            &machine.machine_id,
            "mcp-fixture",
            send,
            shutdown,
        )
        .await
        .unwrap();
    let hub = state.hub.clone();
    let machine = machine.clone();
    tokio::spawn(async move {
        while let Some(message) = receive.recv().await {
            if let ControlMessage::Request {
                id,
                method,
                params,
                actor,
            } = message
            {
                let result = match method.as_str() {
                    "remoteMcpDiscover" => {
                        let mut access = json!({"allowRead": false, "allowOperate": false});
                        access[permission] = json!(allowed.load(Ordering::SeqCst));
                        Ok(access)
                    }
                    "remoteMcp" if allowed.load(Ordering::SeqCst) => {
                        Ok(json!({"registrationId": machine.id, "params": params, "actor": actor}))
                    }
                    _ => Err(crate::error::ApiError::forbidden()),
                };
                hub.response(&machine.id, "mcp-fixture", &id, result).await;
            }
        }
    })
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_remote_mcp_uses_source_team_and_live_consent() {
    let state = web::Data::new(
        AppState::new(ServerConfig {
            bind_addrs: vec!["127.0.0.1:0".parse().unwrap()],
            database_url: std::env::var("TEST_DATABASE_URL").expect("set TEST_DATABASE_URL"),
            public_url: "https://control.test".into(),
            web_origins: vec![],
            auth: crate::auth::config::AuthConfig::development("https://control.test"),
            billing: Default::default(),
            github_app: None,
            push: Default::default(),
            stun_urls: vec![],
            turn_urls: vec![],
            turn_secret: Some("fixture-secret".into()),
            turn_usage_redis_url: None,
        })
        .await
        .unwrap(),
    );
    let owner = state
        .store
        .verified_user(
            &format!("mcp-owner-{}@fixture.test", uuid::Uuid::new_v4()),
            "Owner",
        )
        .await
        .unwrap();
    let outside = state
        .store
        .verified_user(
            &format!("mcp-outside-{}@fixture.test", uuid::Uuid::new_v4()),
            "Outside",
        )
        .await
        .unwrap();
    let login = state.store.new_session(&owner.id).await.unwrap();
    let a = state.store.create_team(&owner.id, "MCP A").await.unwrap();
    let b = state.store.create_team(&owner.id, "MCP B").await.unwrap();
    let (source, credential) = enroll(&state, &owner.id, &a.id, &secret()).await;
    let identity = secret();
    let (target_a, _) = enroll(&state, &owner.id, &a.id, &identity).await;
    let (target_b, _) = enroll(&state, &owner.id, &b.id, &identity).await;
    let (only_b, _) = enroll(&state, &owner.id, &b.id, &secret()).await;
    let (denied, _) = enroll(&state, &owner.id, &a.id, &secret()).await;
    let (workspace_only, _) = enroll(&state, &owner.id, &a.id, &secret()).await;
    let (offline, _) = enroll(&state, &owner.id, &a.id, &secret()).await;
    let (stalled, _) = enroll(&state, &owner.id, &a.id, &secret()).await;
    let (send, mut stalled_requests) = crate::hub::outbox::testing::channel(8);
    let (shutdown, _shutdown_rx) = tokio::sync::watch::channel(None);
    state
        .hub
        .add_daemon(
            &stalled.id,
            &stalled.team_id,
            &stalled.machine_id,
            "stalled",
            send,
            shutdown,
        )
        .await
        .unwrap();
    assert_eq!(target_a.machine_id, target_b.machine_id);
    let consent = Arc::new(AtomicBool::new(true));
    let worker_a = responder(&state, &target_a, "allowRead", consent.clone()).await;
    let worker_b = responder(
        &state,
        &target_b,
        "allowRead",
        Arc::new(AtomicBool::new(true)),
    )
    .await;
    let worker_denied = responder(
        &state,
        &denied,
        "allowRead",
        Arc::new(AtomicBool::new(false)),
    )
    .await;
    let worker_workspace = responder(
        &state,
        &workspace_only,
        "allowWorkspaces",
        Arc::new(AtomicBool::new(true)),
    )
    .await;
    let app = test::init_service(App::new().app_data(state.clone()).configure(configure)).await;
    macro_rules! call {
        ($token:expr, $body:expr) => {
            test::call_service(
                &app,
                test::TestRequest::post()
                    .uri("/api/daemon/mcp")
                    .insert_header(("Authorization", format!("Bearer {}", $token)))
                    .set_json($body)
                    .to_request(),
            )
            .await
        };
    }
    let mut request = json!({"userId": owner.id, "deviceId": "initiating-login", "sessionId": "source-session", "operation": "machines", "arguments": {}});
    assert_eq!(
        call!(login["token"].as_str().unwrap(), &request).status(),
        StatusCode::UNAUTHORIZED
    );
    // One routed daemon that never replies must not hide the responsive machine.
    let response = tokio::time::timeout(
        super::DISCOVERY_TIMEOUT + std::time::Duration::from_secs(5),
        async { call!(&credential, &request) },
    )
    .await
    .expect("discovery must finish before the source's 55-second HTTP timeout");
    assert_eq!(response.status(), StatusCode::OK);
    let listed: Value = test::read_body_json(response).await;
    assert_eq!(listed["teamId"], a.id);
    let mut expected_machines = vec![
        target_a.machine_id.clone(),
        workspace_only.machine_id.clone(),
    ];
    expected_machines.sort();
    assert_eq!(
        listed["machines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["machine"]["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        expected_machines
    );
    assert!(
        matches!(stalled_requests.try_recv(), Ok(ControlMessage::Request { method, .. }) if method == "remoteMcpDiscover")
    );

    request["operation"] = json!("session");
    request["machineId"] = json!(target_a.machine_id);
    request["arguments"] = json!({"sessionId":"remote-session"});

    let invitation = state
        .store
        .invite(
            &owner.id,
            &a.id,
            outside.email.as_deref().unwrap(),
            "member",
        )
        .await
        .unwrap();
    state
        .store
        .accept_invite(&outside.id, invitation["token"].as_str().unwrap())
        .await
        .unwrap();
    request["userId"] = json!(outside.id);
    assert_eq!(call!(&credential, &request).status(), StatusCode::OK);
    state
        .store
        .change_member(&owner.id, &a.id, &outside.id, None)
        .await
        .unwrap();
    assert_eq!(call!(&credential, &request).status(), StatusCode::FORBIDDEN);
    request["userId"] = json!(owner.id);
    let response = call!(&credential, &request);
    assert_eq!(response.status(), StatusCode::OK);
    let forwarded: Value = test::read_body_json(response).await;
    assert_eq!(forwarded["registrationId"], target_a.id);
    assert_eq!(
        forwarded["params"]["source"],
        json!({"teamId": a.id, "machineId": source.machine_id, "sessionId": "source-session"})
    );
    assert_eq!(
        forwarded["params"]["arguments"],
        json!({"sessionId":"remote-session"})
    );
    assert_eq!(forwarded["actor"]["userId"], owner.id);
    assert_eq!(forwarded["actor"]["sourceMachine"]["id"], source.machine_id);

    for (target, expected) in [
        (&only_b.machine_id, StatusCode::NOT_FOUND),
        (&source.machine_id, StatusCode::BAD_REQUEST),
        (&offline.machine_id, StatusCode::SERVICE_UNAVAILABLE),
    ] {
        request["machineId"] = json!(target);
        assert_eq!(call!(&credential, &request).status(), expected);
    }
    request["machineId"] = json!(target_a.machine_id);
    request["teamId"] = json!(b.id);
    assert_eq!(
        call!(&credential, &request).status(),
        StatusCode::BAD_REQUEST
    );
    request.as_object_mut().unwrap().remove("teamId");
    request["userId"] = json!(outside.id);
    assert_eq!(call!(&credential, &request).status(), StatusCode::FORBIDDEN);
    request["userId"] = json!(owner.id);
    for (operation, arguments) in [
        (
            "sessionCreate",
            json!({"requestId":uuid::Uuid::new_v4(), "provider": "codex", "prompt": "Start remote work"}),
        ),
        (
            "sessionSend",
            json!({"requestId":uuid::Uuid::new_v4(), "sessionId": "remote-session", "prompt": "Continue"}),
        ),
        (
            "workspaceCreate",
            json!({"name": "Remote repo", "directories": [{"path": "/srv/repo"}]}),
        ),
    ] {
        request["operation"] = json!(operation);
        request["arguments"] = arguments.clone();
        let response = call!(&credential, &request);
        assert_eq!(response.status(), StatusCode::OK);
        let forwarded: Value = test::read_body_json(response).await;
        assert_eq!(forwarded["registrationId"], target_a.id);
        assert_eq!(forwarded["params"]["operation"], json!(operation));
        assert_eq!(forwarded["params"]["arguments"], arguments);
    }
    request["operation"] = json!("_deskfleet/input/submit");
    assert_eq!(
        call!(&credential, &request).status(),
        StatusCode::BAD_REQUEST
    );
    request["operation"] = json!("session");
    request["arguments"] = json!({"sessionId":"remote-session"});

    // The ordinary user RPC endpoint cannot impersonate this internal route.
    let response = test::call_service(
        &app,
        test::TestRequest::post()
            .uri(&format!(
                "/api/teams/{}/machines/{}/rpc",
                a.id, target_a.machine_id
            ))
            .insert_header((
                "Authorization",
                format!("Bearer {}", login["token"].as_str().unwrap()),
            ))
            .set_json(json!({"method":"remoteMcp","params":{}}))
            .to_request(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    consent.store(false, Ordering::SeqCst);
    assert_eq!(call!(&credential, &request).status(), StatusCode::FORBIDDEN);
    state
        .store
        .revoke_machine(&owner.id, &source.id)
        .await
        .unwrap();
    assert_eq!(
        call!(&credential, &request).status(),
        StatusCode::UNAUTHORIZED
    );
    for worker in [worker_a, worker_b, worker_denied, worker_workspace] {
        worker.abort();
    }
}

mod unit_tests {
    use crate::error::ApiError;
    use crate::remote_mcp::{
        classify_discovery_error,
        exchanges::{answer_text, is_consent_or_auth_denial, is_transient_worker_error},
    };
    use actix_web::http::StatusCode;
    use deskfleet_control_store::session_exchanges::SessionExchange;
    use serde_json::json;

    #[test]
    fn discovery_error_classification_distinguishes_timeout_offline_busy_and_unexpected() {
        assert_eq!(
            classify_discovery_error(&ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                "daemon_timeout",
                "timed out",
            )),
            (true, "discovery_timeout")
        );
        assert_eq!(
            classify_discovery_error(&ApiError::unavailable()),
            (false, "offline")
        );
        assert_eq!(
            classify_discovery_error(&ApiError::busy()),
            (true, "machine_busy")
        );
        assert_eq!(
            classify_discovery_error(&ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "daemon_error",
                "daemon failed",
            )),
            (true, "discovery_failed")
        );
        assert_eq!(
            classify_discovery_error(&ApiError::internal()),
            (true, "discovery_failed")
        );
    }

    #[test]
    fn exchange_answer_text_rejects_malformed_assignment_json() {
        let base = |kind: &str, answer: Option<&str>| SessionExchange {
            id: "ex-1".into(),
            team_id: 1,
            user_id: "u-1".into(),
            owner_key: "owner".into(),
            recipient_key: "recipient".into(),
            binding: json!({"kind": kind}),
            superseded_by: None,
            delivered: true,
            returned: answer.is_some(),
            retained: false,
            waiting_turn_id: None,
            waiting_input_id: None,
            answer: answer.map(str::to_owned),
            failure: None,
            updated_at: 0,
        };

        assert_eq!(answer_text(&base("assignment", None)).unwrap(), None);
        assert_eq!(
            answer_text(&base("question", Some("plain answer"))).unwrap(),
            Some("plain answer".into())
        );
        assert_eq!(
            answer_text(&base("assignment", Some(r#"{"result":"done"}"#))).unwrap(),
            Some("done".into())
        );
        let err = answer_text(&base("assignment", Some("{not json"))).unwrap_err();
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        let err = answer_text(&base("assignment", Some(r#"{"result":123}"#))).unwrap_err();
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[test]
    fn worker_probe_key_dedupes_same_registration_and_session() {
        use crate::remote_mcp::exchanges::worker_probe_key;
        let base = |id: &str, returned: bool, binding: serde_json::Value, answer: Option<&str>| {
            SessionExchange {
                id: id.into(),
                team_id: 1,
                user_id: "u-1".into(),
                owner_key: "owner".into(),
                recipient_key: "recipient".into(),
                binding,
                superseded_by: None,
                delivered: true,
                returned,
                retained: false,
                waiting_turn_id: None,
                waiting_input_id: None,
                answer: answer.map(str::to_owned),
                failure: None,
                updated_at: 0,
            }
        };
        let same_a = base(
            "ex-1",
            true,
            json!({"kind":"assignment","recipient":{"registrationId":"reg-1","sessionId":"s-a"}}),
            None,
        );
        let same_b = base(
            "ex-2",
            true,
            json!({"kind":"assignment","recipient":{"registrationId":"reg-1","sessionId":"s-a"}}),
            None,
        );
        let other_session = base(
            "ex-3",
            true,
            json!({"kind":"assignment","recipient":{"registrationId":"reg-1","sessionId":"s-b"}}),
            None,
        );
        let pending = base(
            "ex-4",
            false,
            json!({"kind":"assignment","recipient":{"registrationId":"reg-1","sessionId":"s-a"}}),
            None,
        );
        let from_answer = base(
            "ex-5",
            true,
            json!({"kind":"assignment","recipient":{"registrationId":"reg-1","sessionId":""}}),
            Some(r#"{"worker":{"sessionId":"s-a"},"result":"ok"}"#),
        );
        let cloud = base(
            "ex-6",
            true,
            json!({"kind":"assignment","loginId":"login-9","recipient":{"sessionId":"cloud-s"}}),
            None,
        );
        assert_eq!(worker_probe_key(&same_a), worker_probe_key(&same_b));
        assert_eq!(worker_probe_key(&same_a), "reg:reg-1:sess:s-a");
        assert_ne!(worker_probe_key(&same_a), worker_probe_key(&other_session));
        assert_eq!(worker_probe_key(&pending), "pending:ex-4");
        assert_ne!(worker_probe_key(&pending), worker_probe_key(&same_a));
        assert_eq!(worker_probe_key(&from_answer), worker_probe_key(&same_a));
        assert_eq!(worker_probe_key(&cloud), "cloud:login-9:sess:cloud-s");
    }

    #[test]
    fn exchange_error_classification_separates_denials_from_transient_and_internal_errors() {
        for denial in [
            ApiError::unauthorized(),
            ApiError::forbidden(),
            ApiError::new(StatusCode::NOT_FOUND, "not_found", "revoked"),
            ApiError::new(StatusCode::CONFLICT, "conflict", "archived"),
            ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "daemon_error",
                "withdrawn",
            ),
        ] {
            assert!(
                is_consent_or_auth_denial(&denial),
                "expected denial: {denial:?}"
            );
            assert!(
                !is_transient_worker_error(&denial),
                "not transient: {denial:?}"
            );
        }

        for transient in [
            ApiError::unavailable(),
            ApiError::busy(),
            ApiError::new(StatusCode::GATEWAY_TIMEOUT, "daemon_timeout", "timed out"),
        ] {
            assert!(
                is_transient_worker_error(&transient),
                "expected transient: {transient:?}"
            );
            assert!(
                !is_consent_or_auth_denial(&transient),
                "not denial: {transient:?}"
            );
        }

        let internal = ApiError::internal();
        assert!(!is_consent_or_auth_denial(&internal));
        assert!(!is_transient_worker_error(&internal));
    }
}
