//! Real-PostgreSQL regressions for signaling across independent API instances.

use super::*;
use crate::hub::outbox::testing as mpsc;
use crate::{config::ServerConfig, peers};
use actix_web::{http::StatusCode, test};
use deskfleet_control_store::{PeerCandidateState, PeerOfferState, now_ms};
use sea_orm::{ConnectionTrait, Database, DatabaseConnection, DbBackend, Statement};
use tokio::sync::watch;

#[path = "cloudflare_turn_tests.rs"]
mod cloudflare_turn_tests;
#[path = "creation_failure_tests.rs"]
mod creation_failure_tests;
#[path = "ingress_tests.rs"]
mod ingress_tests;
#[path = "local_tests.rs"]
mod local_tests;
#[path = "mcp_tests.rs"]
mod mcp_tests;
#[path = "mux_tests.rs"]
mod mux_tests;
#[path = "turn_settings_tests.rs"]
mod turn_settings_tests;

struct Fixture {
    admin: DatabaseConnection,
    schema: String,
    a: web::Data<AppState>,
    b: web::Data<AppState>,
    machine: String,
    registration: String,
    team: String,
    token: String,
    login: String,
    requests: mpsc::Receiver,
    events: mpsc::Receiver,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_turn_secret(None).await
    }

    async fn with_turn_secret(turn_secret: Option<&str>) -> Self {
        Self::with_ice_servers(vec![], vec![], turn_secret).await
    }

    async fn with_ice_servers(
        stun_urls: Vec<String>,
        turn_urls: Vec<String>,
        turn_secret: Option<&str>,
    ) -> Self {
        Self::with_cloudflare(stun_urls, turn_urls, turn_secret, None).await
    }

    async fn with_cloudflare(
        stun_urls: Vec<String>,
        turn_urls: Vec<String>,
        turn_secret: Option<&str>,
        cloudflare_origin: Option<&str>,
    ) -> Self {
        let url = std::env::var("TEST_DATABASE_URL").expect("set TEST_DATABASE_URL");
        let admin = Database::connect(&url).await.unwrap();
        // Fault-injection triggers must not affect concurrently running cases.
        // Both API instances still share this test's database tables and inboxes.
        let schema = format!("signaling_test_{}", uuid::Uuid::new_v4().simple());
        admin
            .execute_unprepared(&format!("CREATE SCHEMA {schema}"))
            .await
            .unwrap();
        let separator = if url.contains('?') { '&' } else { '?' };
        let config = ServerConfig {
            bind_addrs: vec!["127.0.0.1:0".parse().unwrap()],
            database_url: format!("{url}{separator}options=-csearch_path%3D{schema}"),
            public_url: "https://shared-control.test".into(),
            web_origins: vec![],
            auth: crate::auth::config::AuthConfig::development("https://shared-control.test"),
            billing: Default::default(),
            github_app: None,
            push: Default::default(),
            stun_urls,
            turn_urls,
            turn_secret: turn_secret.map(str::to_owned),
            turn_usage_redis_url: None,
        };
        let service = |store| match cloudflare_origin {
            Some(origin) => Ok(crate::cloudflare_turn::Service::with_endpoints(
                store, origin,
            )),
            None => crate::cloudflare_turn::Service::new(store),
        };
        let a = AppState::with_cloudflare_service(config.clone(), service)
            .await
            .unwrap();
        let b = AppState::with_cloudflare_service(config, service)
            .await
            .unwrap();
        let a = web::Data::new(a);
        let b = web::Data::new(b);
        let user = a
            .store
            .verified_user(
                &format!("shared-{}@fixture.test", uuid::Uuid::new_v4()),
                "Owner",
            )
            .await
            .unwrap();
        let team = a
            .store
            .create_team(&user.id, "Shared signaling")
            .await
            .unwrap();
        let (machine, _) = a
            .store
            .enroll(
                &user.id,
                &team.id,
                "Remote daemon",
                &uuid::Uuid::new_v4().to_string(),
                "1",
                json!({}),
                &deskfleet_control_store::secret(),
            )
            .await
            .unwrap();
        let session = a.store.new_session(&user.id).await.unwrap();
        let token = session["token"].as_str().unwrap().to_owned();
        let login = a.store.authenticate(&token).await.unwrap().id;
        let (send, requests) = mpsc::channel(64);
        let (shutdown, _shutdown) = watch::channel(None);
        b.hub
            .add_daemon(
                &machine.id,
                &machine.team_id,
                &machine.machine_id,
                "daemon-b",
                send,
                shutdown,
            )
            .await
            .unwrap();
        let (send, events) = mpsc::channel(64);
        let (shutdown, _shutdown) = watch::channel(None);
        a.hub
            .add_client(&login, &user.id, "client-a", send, shutdown)
            .await
            .unwrap();
        Self {
            admin,
            schema,
            a,
            b,
            machine: machine.machine_id,
            registration: machine.id,
            team: team.id,
            token,
            login,
            requests,
            events,
        }
    }

    async fn peer(&self) -> String {
        let response = peers::create(
            request(&self.token),
            self.a.clone(),
            web::Json(peers::Create {
                team_id: self.team.clone(),
                machine_id: self.machine.clone(),
                purpose: "agent".into(),
            }),
        )
        .await
        .unwrap();
        response["peerId"].as_str().unwrap().into()
    }

    async fn response(&self, id: &str, value: Value) {
        self.b
            .hub
            .response(&self.registration, "daemon-b", id, Ok(value))
            .await;
    }

    async fn next_request(&mut self, method: &str) -> (String, Value) {
        let message = tokio::time::timeout(Duration::from_secs(5), self.requests.recv())
            .await
            .expect("request must reach the daemon on instance B")
            .unwrap();
        match message {
            ControlMessage::Request {
                id,
                method: actual,
                params,
                ..
            } => {
                assert_eq!(actual, method);
                (id, params)
            }
            _ => panic!("unexpected daemon message: {message:?}"),
        }
    }

    async fn close(self) {
        self.b
            .hub
            .remove_daemon(&self.registration, "daemon-b")
            .await;
        self.a.hub.remove_client(&self.login, "client-a").await;
        let a = self.a.store.clone();
        let b = self.b.store.clone();
        drop(self.a);
        drop(self.b);
        a.close().await.unwrap();
        b.close().await.unwrap();
        self.admin
            .execute_unprepared(&format!("DROP SCHEMA {} CASCADE", self.schema))
            .await
            .unwrap();
        self.admin.close().await.unwrap();
    }
}

fn request(token: &str) -> HttpRequest {
    test::TestRequest::default()
        .insert_header(("Authorization", format!("Bearer {token}")))
        .to_http_request()
}

fn candidate_value(port: u16) -> Value {
    json!({"candidate":format!("candidate:1 1 UDP 1 127.0.0.1 {port} typ host"),"sdpMlineIndex":0})
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn cancelled_creation_holds_only_a_short_reservation_and_cannot_activate_after_expiry() {
    let mut fixture = Fixture::new().await;
    let state = fixture.a.clone();
    let (token, team, machine) = (
        fixture.token.clone(),
        fixture.team.clone(),
        fixture.machine.clone(),
    );
    let creating = actix_web::rt::spawn(async move {
        peers::create_local(
            request(&token),
            state,
            web::Json(peers::Create {
                team_id: team,
                machine_id: machine,
                purpose: "agent".into(),
            }),
        )
        .await
    });
    // Abort after the grant commits but while daemon delivery is still waiting.
    let (_, params) = fixture.next_request("peer.local").await;
    let grant: PeerAuthorization = serde_json::from_value(params["authorization"].clone()).unwrap();
    creating.abort();
    assert!(creating.await.unwrap_err().is_cancelled());
    let expires = chrono::DateTime::parse_from_rfc3339(&grant.expires_at)
        .unwrap()
        .timestamp_millis();
    let db = fixture.a.store.database();
    let row = db
        .query_one_raw(sea_orm::Statement::from_sql_and_values(
            sea_orm::DbBackend::Postgres,
            "SELECT expires_at FROM cp_peers WHERE id=$1",
            [grant.peer_id.clone().into()],
        ))
        .await
        .unwrap()
        .unwrap();
    let reserved: i64 = row.try_get("", "expires_at").unwrap();
    assert!(reserved > now_ms() + 60_000 && reserved <= now_ms() + 120_000);
    assert!(reserved < expires);
    for _ in 0..15 {
        let mut another = grant.clone();
        another.peer_id = uuid::Uuid::new_v4().to_string();
        fixture
            .b
            .store
            .reserve_peer(&another, &fixture.login, expires)
            .await
            .unwrap();
    }
    let mut replacement = grant.clone();
    replacement.peer_id = uuid::Uuid::new_v4().to_string();
    assert!(matches!(
        fixture
            .b
            .store
            .reserve_peer(&replacement, &fixture.login, expires)
            .await,
        Err(deskfleet_control_store::Error::Limited(_))
    ));
    // Advance this reservation past its lease without a minute-long wall-clock test.
    db.execute_raw(sea_orm::Statement::from_sql_and_values(
        sea_orm::DbBackend::Postgres,
        "UPDATE cp_peers SET expires_at=0 WHERE id=$1",
        [grant.peer_id.clone().into()],
    ))
    .await
    .unwrap();
    assert!(fixture.a.store.activate_peer(&grant.peer_id).await.is_err());
    fixture
        .b
        .store
        .reserve_peer(&replacement, &fixture.login, expires)
        .await
        .unwrap();
    fixture
        .a
        .store
        .activate_peer(&replacement.peer_id)
        .await
        .unwrap();
    let row = db
        .query_one_raw(sea_orm::Statement::from_sql_and_values(
            sea_orm::DbBackend::Postgres,
            "SELECT expires_at,grant_json FROM cp_peers WHERE id=$1",
            [replacement.peer_id.clone().into()],
        ))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.try_get::<i64>("", "expires_at").unwrap(), expires);
    assert_eq!(
        row.try_get::<Value>("", "grant_json").unwrap(),
        serde_json::to_value(replacement).unwrap()
    );
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn reservation_survives_the_full_daemon_rpc_window() {
    let fixture = Fixture::new().await;
    let original = fixture.peer().await;
    let mut grant = fixture
        .a
        .store
        .peer(&original, &fixture.login)
        .await
        .unwrap();
    grant.peer_id = uuid::Uuid::new_v4().to_string();
    let expires = chrono::DateTime::parse_from_rfc3339(&grant.expires_at)
        .unwrap()
        .timestamp_millis();
    fixture
        .a
        .store
        .reserve_peer(&grant, &fixture.login, expires)
        .await
        .unwrap();
    // Simulate consuming the entire 60-second RPC window. With the old lease,
    // the successful reply would now race expiry and could not be activated.
    fixture
        .a
        .store
        .database()
        .execute_raw(sea_orm::Statement::from_sql_and_values(
            sea_orm::DbBackend::Postgres,
            "UPDATE cp_peers SET expires_at=expires_at-60000 WHERE id=$1",
            [grant.peer_id.clone().into()],
        ))
        .await
        .unwrap();
    fixture.b.store.activate_peer(&grant.peer_id).await.unwrap();
    let row = fixture
        .a
        .store
        .database()
        .query_one_raw(sea_orm::Statement::from_sql_and_values(
            sea_orm::DbBackend::Postgres,
            "SELECT expires_at FROM cp_peers WHERE id=$1",
            [grant.peer_id.clone().into()],
        ))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.try_get::<i64>("", "expires_at").unwrap(), expires);
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn signaling_http_limits_reject_bodies_before_authorization_and_persistence() {
    let fixture = Fixture::new().await;
    let app = test::init_service(
        actix_web::App::new()
            .app_data(fixture.a.clone())
            .configure(crate::configure),
    )
    .await;
    for (route, body) in [
        ("offer", json!({"sdp":"x".repeat(2 * 1024 * 1024)})),
        (
            "candidate",
            json!({"candidate":{"candidate":"x".repeat(32 * 1024)}}),
        ),
    ] {
        let response = test::call_service(
            &app,
            test::TestRequest::post()
                .uri(&format!("/api/peers/unused/{route}"))
                .set_json(body)
                .to_request(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }
    drop(app);
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn signaling_budget_upgrade_revokes_only_oversized_negotiations() {
    let fixture = Fixture::new().await;
    let oversized = fixture.peer().await;
    let valid = fixture.peer().await;
    fixture
        .a
        .store
        .prepare_peer_offer(&oversized, &peers::tests::sdp(), &Value::Null)
        .await
        .unwrap();
    fixture
        .a
        .store
        .prepare_peer_offer(&valid, &peers::tests::sdp(), &Value::Null)
        .await
        .unwrap();
    let db = fixture.a.store.database();
    db.execute_unprepared(
        "ALTER TABLE cp_peer_negotiations DROP CONSTRAINT cp_negotiation_options_bytes,
        DROP CONSTRAINT cp_negotiation_pending_bytes, DROP CONSTRAINT cp_negotiation_offer_bytes,
        DROP CONSTRAINT cp_negotiation_answer_bytes; DELETE FROM cp_migrations WHERE version=24",
    )
    .await
    .unwrap();
    db.execute_raw(sea_orm::Statement::from_sql_and_values(sea_orm::DbBackend::Postgres,
        "UPDATE cp_peer_negotiations SET options=jsonb_build_object('extra',repeat('x',1025)) WHERE peer_id=$1", [oversized.clone().into()]
    )).await.unwrap();
    deskfleet_control_store::schema::migrate(db).await.unwrap();
    assert!(
        fixture
            .a
            .store
            .peer(&oversized, &fixture.login)
            .await
            .is_err()
    );
    assert!(fixture.a.store.peer(&valid, &fixture.login).await.is_ok());
    assert!(
        fixture
            .a
            .store
            .peer_for_close(&oversized, &fixture.login)
            .await
            .is_ok()
    );
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn peer_admission_serializes_replicas_and_retains_cleanup_receipts() {
    let fixture = Fixture::new().await;
    let first = fixture.peer().await;
    let template = fixture.a.store.peer(&first, &fixture.login).await.unwrap();
    let mut requests = Vec::new();
    let expires = now_ms() + 60_000;
    for index in 0..32 {
        let store = if index % 2 == 0 {
            fixture.a.store.clone()
        } else {
            fixture.b.store.clone()
        };
        let mut grant = template.clone();
        grant.peer_id = uuid::Uuid::new_v4().to_string();
        let login = fixture.login.clone();
        requests.push(actix_web::rt::spawn(async move {
            store.save_peer(&grant, &login, expires).await
        }));
    }
    let mut accepted = 1;
    for request in requests {
        match request.await.unwrap() {
            Ok(()) => accepted += 1,
            Err(deskfleet_control_store::Error::Limited(_)) => {}
            Err(error) => panic!("unexpected admission failure: {error}"),
        }
    }
    assert_eq!(accepted, 16);
    fixture.a.store.revoke_peer(&first).await.unwrap();
    let mut replacement = template.clone();
    replacement.peer_id = uuid::Uuid::new_v4().to_string();
    fixture
        .b
        .store
        .save_peer(&replacement, &fixture.login, expires)
        .await
        .unwrap();
    // Recently expired/revoked grants remain addressable for acknowledged close.
    fixture.a.store.prune_auth_records(1000).await.unwrap();
    assert!(
        fixture
            .a
            .store
            .peer_for_close(&first, &fixture.login)
            .await
            .is_ok()
    );
    fixture
        .a
        .store
        .database()
        .execute_unprepared("UPDATE cp_peers SET expires_at=0")
        .await
        .unwrap();
    fixture.a.store.prune_auth_records(1).await.unwrap();
    let row = fixture
        .a
        .store
        .database()
        .query_one_raw(sea_orm::Statement::from_string(
            sea_orm::DbBackend::Postgres,
            "SELECT count(*) AS count FROM cp_peers",
        ))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.try_get::<i64>("", "count").unwrap(), 16);
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn signaling_byte_budgets_hold_across_concurrent_writers() {
    let fixture = Fixture::new().await;
    let peer = fixture.peer().await;
    let oversized = json!({"candidate":"a", "extra":"x".repeat(32_768)});
    assert!(
        fixture
            .a
            .store
            .queue_peer_candidate(&peer, &oversized)
            .await
            .is_err()
    );
    assert!(
        fixture
            .a
            .store
            .prepare_peer_offer(&peer, &peers::tests::sdp(), &json!({"extra":true}))
            .await
            .is_err()
    );
    let candidate = json!({"candidate":"x".repeat(16_384),"sdpMlineIndex":0});
    let mut writes = Vec::new();
    for index in 0..32 {
        let store = if index % 2 == 0 {
            fixture.a.store.clone()
        } else {
            fixture.b.store.clone()
        };
        let (peer, candidate) = (peer.clone(), candidate.clone());
        writes.push(actix_web::rt::spawn(async move {
            store.queue_peer_candidate(&peer, &candidate).await
        }));
    }
    let mut accepted = 0;
    for write in writes {
        if write.await.unwrap().is_ok() {
            accepted += 1;
        }
    }
    assert!(accepted > 0 && accepted < 32);
    let row = fixture.a.store.database().query_one_raw(sea_orm::Statement::from_sql_and_values(
        sea_orm::DbBackend::Postgres,
        "SELECT octet_length(pending::text) AS bytes FROM cp_peer_negotiations WHERE peer_id=$1", [peer.into()],
    )).await.unwrap().unwrap();
    assert!(row.try_get::<i32>("", "bytes").unwrap() <= 262_144);
    assert!(fixture.a.store.database().execute_unprepared(
        "UPDATE cp_peer_negotiations SET options=jsonb_build_object('extra',repeat('x',1025))"
    ).await.is_err());
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn opaque_daemon_events_never_reach_client_fanout() {
    let fixture = Fixture::new().await;
    let peer = fixture.peer().await;
    assert!(
        daemon_event(
            &fixture.b,
            &fixture.registration,
            "daemon-b",
            peer,
            json!({"kind":"stateChanged","state":"connected","extra":"x".repeat(32_768)})
        )
        .await
        .is_err()
    );
    let row = fixture
        .a
        .store
        .database()
        .query_one_raw(sea_orm::Statement::from_string(
            sea_orm::DbBackend::Postgres,
            "SELECT count(*) AS count FROM cp_realtime_messages WHERE payload::text LIKE '%extra%'",
        ))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.try_get::<i64>("", "count").unwrap(), 0);
    fixture.close().await;
}

fn start_offer(
    state: web::Data<AppState>,
    token: String,
    peer: String,
    sdp: String,
) -> tokio::task::JoinHandle<Result<web::Json<Value>>> {
    actix_web::rt::spawn(async move {
        offer(
            request(&token),
            state,
            peer.into(),
            web::Json(Offer {
                sdp,
                options: Value::Null,
            }),
        )
        .await
    })
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn shared_offer_candidates_and_daemon_ice_cross_instances() {
    let mut fixture = Fixture::new().await;
    let peer = fixture.peer().await;
    let sdp = peers::tests::sdp();
    let answer = sdp.replace("ice-ufrag:one", "ice-ufrag:two");
    // B receives a candidate before A receives the offer.
    candidate(
        request(&fixture.token),
        fixture.b.clone(),
        peer.clone().into(),
        web::Json(Candidate {
            candidate: candidate_value(10_001),
        }),
    )
    .await
    .unwrap();
    let first = start_offer(
        fixture.a.clone(),
        fixture.token.clone(),
        peer.clone(),
        sdp.clone(),
    );
    let (offer_id, params) = fixture.next_request("peer.offer").await;
    assert_eq!(params["sdp"], sdp);
    let repeated = start_offer(
        fixture.b.clone(),
        fixture.token.clone(),
        peer.clone(),
        sdp.clone(),
    );
    let mismatch = offer(
        request(&fixture.token),
        fixture.b.clone(),
        peer.clone().into(),
        web::Json(Offer {
            sdp: sdp.clone(),
            options: json!({"different":true}),
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(mismatch.status, StatusCode::BAD_REQUEST);
    // A receives another candidate while the daemon is still making its answer.
    candidate(
        request(&fixture.token),
        fixture.a.clone(),
        peer.clone().into(),
        web::Json(Candidate {
            candidate: candidate_value(10_002),
        }),
    )
    .await
    .unwrap();
    assert!(fixture.requests.try_recv().is_err());
    let state = fixture.b.clone();
    let machine = fixture.registration.clone();
    let event_peer = peer.clone();
    let early_ice = actix_web::rt::spawn(async move {
        daemon_event(
            &state,
            &machine,
            "daemon-b",
            event_peer,
            json!({"kind":"iceCandidate","candidate":candidate_value(10_003)}),
        )
        .await
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(30), fixture.events.recv())
            .await
            .is_err()
    );
    assert!(!first.is_finished() && !repeated.is_finished() && !early_ice.is_finished());
    fixture.response(&offer_id, json!({"sdp":answer})).await;
    for port in [10_001, 10_002] {
        let (id, params) = fixture.next_request("peer.candidate").await;
        assert_eq!(params["candidate"]["usernameFragment"], "one");
        assert!(
            params["candidate"]["candidate"]
                .as_str()
                .unwrap()
                .contains(&port.to_string())
        );
        fixture.response(&id, json!({})).await;
    }
    assert_eq!(first.await.unwrap().unwrap()["sdp"], answer);
    assert_eq!(repeated.await.unwrap().unwrap()["sdp"], answer);
    early_ice.await.unwrap().unwrap();
    let event = tokio::time::timeout(Duration::from_secs(5), fixture.events.recv())
        .await
        .unwrap()
        .unwrap();
    let ControlMessage::PeerEvent { event, .. } = event else {
        panic!("expected ICE event")
    };
    assert_eq!(event["candidate"]["usernameFragment"], "two");
    assert_eq!(event["candidate"]["sdpMid"], "data");
    assert!(
        fixture.requests.try_recv().is_err(),
        "duplicate offers must not reach the daemon"
    );
    fixture.a.store.prune_realtime().await.unwrap();
    assert_eq!(
        fixture.b.store.peer_answer(&peer).await.unwrap(),
        Some(answer)
    );
    let state = fixture.a.clone();
    let token = fixture.token.clone();
    let candidate_peer = peer.clone();
    let sending = actix_web::rt::spawn(async move {
        candidate(
            request(&token),
            state,
            candidate_peer.into(),
            web::Json(Candidate {
                candidate: candidate_value(10_007),
            }),
        )
        .await
    });
    let (id, params) = fixture.next_request("peer.candidate").await;
    assert_eq!(params["candidate"]["usernameFragment"], "one");
    fixture.response(&id, json!({})).await;
    sending.await.unwrap().unwrap();
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn closing_shared_peer_during_offer_prevents_answer_and_ice_publication() {
    let mut fixture = Fixture::new().await;
    let peer = fixture.peer().await;
    let sdp = peers::tests::sdp();
    let offering = start_offer(
        fixture.a.clone(),
        fixture.token.clone(),
        peer.clone(),
        sdp.clone(),
    );
    let (id, _) = fixture.next_request("peer.offer").await;
    let state = fixture.b.clone();
    let machine = fixture.registration.clone();
    let event_peer = peer.clone();
    let early_ice = actix_web::rt::spawn(async move {
        daemon_event(
            &state,
            &machine,
            "daemon-b",
            event_peer,
            json!({"kind":"iceCandidate","candidate":candidate_value(10_004)}),
        )
        .await
    });
    peers::close(
        request(&fixture.token),
        fixture.b.clone(),
        peer.clone().into(),
    )
    .await
    .unwrap();
    fixture.response(&id, json!({"sdp":sdp})).await;
    assert!(offering.await.unwrap().is_err());
    assert!(early_ice.await.unwrap().is_err());
    assert!(fixture.a.store.peer_answer(&peer).await.is_err());
    while let Ok(event) = fixture.events.try_recv() {
        assert!(!matches!(event, ControlMessage::PeerEvent { .. }));
    }
    fixture.a.store.prune_realtime().await.unwrap();
    assert_negotiation_absent(&fixture, &peer).await;
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn offer_revoked_during_delivery_notifies_the_daemon_after_it_answers() {
    let mut fixture = Fixture::new().await;
    let sdp = peers::tests::sdp();
    // Each revocation commits while the daemon handles the offer. Its own notice
    // is dropped, as if it reached the daemon first and closed nothing.
    let peer = fixture.peer().await;
    let offering = start_offer(
        fixture.a.clone(),
        fixture.token.clone(),
        peer.clone(),
        sdp.clone(),
    );
    let (id, _) = fixture.next_request("peer.offer").await;
    fixture
        .a
        .store
        .revoke_login_peers(&fixture.login)
        .await
        .unwrap();
    fixture.response(&id, json!({"sdp":sdp})).await;
    // The answer cannot be committed for a revoked grant.
    assert_eq!(
        offering.await.unwrap().unwrap_err().status,
        StatusCode::NOT_FOUND
    );
    assert_revoked_again(&mut fixture, &peer).await;

    let peer = fixture.peer().await;
    let offering = start_offer(
        fixture.a.clone(),
        fixture.token.clone(),
        peer.clone(),
        sdp.clone(),
    );
    let (id, _) = fixture.next_request("peer.offer").await;
    fixture.a.store.logout(&fixture.login).await.unwrap();
    fixture.response(&id, json!({"sdp":sdp})).await;
    // The answer is committed, then the final authorization check fails.
    assert_eq!(
        offering.await.unwrap().unwrap_err().status,
        StatusCode::UNAUTHORIZED
    );
    assert_revoked_again(&mut fixture, &peer).await;
    assert!(fixture.a.store.peer_answer(&peer).await.is_err());
    fixture.close().await;
}

async fn assert_revoked_again(fixture: &mut Fixture, peer: &str) {
    let message = tokio::time::timeout(Duration::from_secs(5), fixture.requests.recv())
        .await
        .expect("the daemon must close the peer it created for this offer")
        .unwrap();
    assert!(matches!(
        message,
        ControlMessage::PeerRevoked { peer_id, reason }
            if peer_id == peer && reason == "negotiation_failed"
    ));
    assert!(fixture.requests.try_recv().is_err());
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn shared_negotiation_bounds_candidates_and_never_replays_expired_offer() {
    let mut fixture = Fixture::new().await;
    let peer = fixture.peer().await;
    for _ in 0..256 {
        assert_eq!(
            fixture
                .a
                .store
                .queue_peer_candidate(&peer, &candidate_value(10_005))
                .await
                .unwrap(),
            PeerCandidateState::Queued
        );
    }
    assert!(
        fixture
            .b
            .store
            .queue_peer_candidate(&peer, &candidate_value(10_006))
            .await
            .is_err()
    );
    let sdp = peers::tests::sdp();
    assert_eq!(
        fixture
            .a
            .store
            .prepare_peer_offer(&peer, &sdp, &Value::Null)
            .await
            .unwrap(),
        PeerOfferState::Start
    );
    assert_eq!(
        fixture
            .b
            .store
            .prepare_peer_offer(&peer, &sdp, &Value::Null)
            .await
            .unwrap(),
        PeerOfferState::Waiting
    );
    let changed = sdp.replace("ice-ufrag:one", "ice-ufrag:other");
    assert!(
        fixture
            .b
            .store
            .prepare_peer_offer(&peer, &changed, &Value::Null)
            .await
            .is_err()
    );
    fixture
        .a
        .store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "UPDATE cp_peer_negotiations SET started_at=$2 WHERE peer_id=$1",
            vec![peer.clone().into(), (now_ms() - 60_001).into()],
        ))
        .await
        .unwrap();
    // Simulates the request owner dying after sending its offer. Another instance
    // rejects that attempt instead of replaying a side effect with unknown outcome.
    let failure = offer(
        request(&fixture.token),
        fixture.b.clone(),
        peer.clone().into(),
        web::Json(Offer {
            sdp,
            options: Value::Null,
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(failure.status, StatusCode::BAD_REQUEST);
    assert!(fixture.a.store.peer(&peer, &fixture.login).await.is_err());
    let message = tokio::time::timeout(Duration::from_secs(5), fixture.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(message, ControlMessage::PeerRevoked { .. }),
        "the stale offer must never reach the daemon"
    );
    let expired = fixture.peer().await;
    fixture
        .a
        .store
        .queue_peer_candidate(&expired, &candidate_value(10_008))
        .await
        .unwrap();
    fixture
        .a
        .store
        .database()
        .execute_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "UPDATE cp_peers SET expires_at=$2 WHERE id=$1",
            vec![expired.clone().into(), (now_ms() - 1).into()],
        ))
        .await
        .unwrap();
    fixture.a.store.prune_realtime().await.unwrap();
    assert_negotiation_absent(&fixture, &peer).await;
    assert_negotiation_absent(&fixture, &expired).await;
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn post_answer_ice_forwarding_failure_keeps_shared_negotiation() {
    let mut fixture = Fixture::new().await;
    let peer = fixture.peer().await;
    let sdp = peers::tests::sdp();
    let answer = sdp.replace("ice-ufrag:one", "ice-ufrag:two");
    // Buffered before the answer; normalization fails only while forwarding.
    candidate(
        request(&fixture.token),
        fixture.a.clone(),
        peer.clone().into(),
        web::Json(Candidate {
            candidate: json!({
                "candidate":"candidate:1 1 UDP 1 127.0.0.1 10009 typ host",
                "sdpMlineIndex":99
            }),
        }),
    )
    .await
    .unwrap();
    let starter = start_offer(
        fixture.a.clone(),
        fixture.token.clone(),
        peer.clone(),
        sdp.clone(),
    );
    let (id, _) = fixture.next_request("peer.offer").await;
    let waiter = start_offer(
        fixture.b.clone(),
        fixture.token.clone(),
        peer.clone(),
        sdp.clone(),
    );
    fixture.response(&id, json!({"sdp":answer})).await;
    assert_eq!(starter.await.unwrap().unwrap()["sdp"], answer);
    assert_eq!(waiter.await.unwrap().unwrap()["sdp"], answer);
    assert_eq!(
        fixture.a.store.peer_answer(&peer).await.unwrap(),
        Some(answer.clone())
    );
    assert!(fixture.a.store.peer(&peer, &fixture.login).await.is_ok());
    assert!(!fixture.a.store.fail_peer_offer(&peer).await.unwrap());
    assert_eq!(
        fixture.b.store.peer_answer(&peer).await.unwrap(),
        Some(answer)
    );
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn closed_peer_revokes_grant_when_client_notify_fails() {
    let fixture = Fixture::new().await;
    let peer = fixture.peer().await;
    fixture
        .b
        .store
        .database()
        .execute_unprepared(
            "CREATE FUNCTION reject_realtime_messages() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected notify failure'; END; $$ LANGUAGE plpgsql",
        )
        .await
        .unwrap();
    fixture
        .b
        .store
        .database()
        .execute_unprepared(
            "CREATE TRIGGER reject_realtime_messages BEFORE INSERT ON cp_realtime_messages FOR EACH ROW EXECUTE FUNCTION reject_realtime_messages()",
        )
        .await
        .unwrap();
    let result = daemon_event(
        &fixture.b,
        &fixture.registration,
        "daemon-b",
        peer.clone(),
        json!({"kind":"stateChanged","state":"closed"}),
    )
    .await;
    let _ = fixture
        .b
        .store
        .database()
        .execute_unprepared(
            "DROP TRIGGER IF EXISTS reject_realtime_messages ON cp_realtime_messages",
        )
        .await;
    let _ = fixture
        .b
        .store
        .database()
        .execute_unprepared("DROP FUNCTION IF EXISTS reject_realtime_messages()")
        .await;
    assert!(result.is_err());
    assert!(fixture.a.store.peer(&peer, &fixture.login).await.is_err());
    assert!(
        fixture
            .a
            .store
            .valid_machine_peers(&fixture.registration)
            .await
            .unwrap()
            .is_empty()
    );
    fixture.close().await;
}

async fn assert_negotiation_absent(fixture: &Fixture, peer_id: &str) {
    assert!(
        fixture
            .a
            .store
            .database()
            .query_one_raw(Statement::from_sql_and_values(
                DbBackend::Postgres,
                "SELECT peer_id FROM cp_peer_negotiations WHERE peer_id=$1",
                vec![peer_id.into()],
            ))
            .await
            .unwrap()
            .is_none()
    );
}
