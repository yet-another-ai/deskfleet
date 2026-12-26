use super::*;
use crate::remote_mcp::{Source, dispatch};
use deskfleet_control_store::secret;
use deskfleet_protocol::control::{ControlMessage, RemoteMcpOperation};

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn hosted_schedule_reply_is_bound_to_machine_owner_and_run() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = listener.local_addr().unwrap();
    let count = web::Data::new(AtomicUsize::new(0));
    let calls = count.clone();
    let server = HttpServer::new(move || {
        App::new().app_data(calls.clone()).route("/eve/v1/session/cloud",
            web::post().to(|req: HttpRequest, body: web::Json<Value>, count: web::Data<AtomicUsize>| async move {
                check_secret(&req);
                assert_eq!(req.headers().get("x-deskfleet-message-origin").unwrap(), "worker");
                let attempt = count.fetch_add(1, Ordering::SeqCst);
                assert!(body.to_string().contains(if attempt == 0 { "interrupted" } else { "reported_failure" }));
                HttpResponse::Accepted().json(json!({"deliveryId":uuid::Uuid::new_v4()}))
            }))
    }).workers(1).listen(listener).unwrap().run();
    let stop = server.handle();
    actix_web::rt::spawn(server);
    let (db, state, sdk) = fixture_state(endpoint).await;
    let state = web::Data::new(state);
    let store = &state.store;
    let user = store
        .verified_user("jobs@fixture.test", "Owner")
        .await
        .unwrap();
    store.grant_site_admin(&user.id).await.unwrap();
    let mut limits = store.plan_limits(Plan::Free).await.unwrap();
    limits.super_agent_tokens = Some(100);
    store
        .update_plan_limits(&user.id, Plan::Free, limits)
        .await
        .unwrap();
    let session = store.new_session(&user.id).await.unwrap();
    let login = store
        .delegated_login(session["sessionId"].as_str().unwrap())
        .await
        .unwrap();
    let team = store.create_team(&user.id, "Jobs").await.unwrap();
    sdk.override_gate(rollout::GATE, true, Some(&team.id));
    store.bind_cloud_session(&team.id, "cloud").await.unwrap();
    let (machine, token) = store
        .enroll(
            &user.id,
            &team.id,
            "runner",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &secret(),
        )
        .await
        .unwrap();
    let (_, other) = store
        .enroll(
            &user.id,
            &team.id,
            "other",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &secret(),
        )
        .await
        .unwrap();
    let (out, mut incoming) = crate::hub::outbox::testing::channel(4);
    let (shutdown, _) = tokio::sync::watch::channel(None);
    state
        .hub
        .add_daemon(
            &machine.id,
            &team.id,
            &machine.machine_id,
            "runner",
            out,
            shutdown,
        )
        .await
        .unwrap();
    let schedule_id = uuid::Uuid::new_v4();
    let args = json!({"operationId":schedule_id,"workspaceId":"1","schedule":{"target":{"kind":"new","context":"worktree","provider":"codex"}}});
    let source = Source {
        login_id: Some(&login.id),
        team_id: &team.id,
        session_id: "cloud",
        machine_id: None,
        super_agent: true,
    };
    let create = dispatch(
        &state,
        source,
        crate::api::actor(&login),
        RemoteMcpOperation::ScheduleCreate,
        Some(&machine.machine_id),
        &args,
    );
    let daemon = async {
        let Some(ControlMessage::Request { id, params, .. }) = incoming.recv().await else {
            panic!("expected schedule request")
        };
        state
            .hub
            .response(&machine.id, "runner", &id, Ok(json!({"id":schedule_id})))
            .await;
        params["scheduleSubscription"].as_str().unwrap().to_owned()
    };
    let (result, subscription) = tokio::join!(create, daemon);
    assert_eq!(result.unwrap()["id"], schedule_id.to_string());
    let report = json!({"userId":user.id,"subscription":subscription,"scheduleId":schedule_id,"runId":uuid::Uuid::new_v4(),
        "facts":{"turnId":"30","state":"interrupted","error":"Agent stopped before delivery"}});
    let app = test::init_service(
        App::new()
            .app_data(state.clone())
            .configure(crate::configure),
    )
    .await;
    let request = |token: &str, data: &Value| {
        test::TestRequest::post()
            .uri("/api/daemon/schedule-report")
            .insert_header(("Authorization", format!("Bearer {token}")))
            .set_json(data)
            .to_request()
    };
    let mut wrong = report.clone();
    wrong["scheduleId"] = json!(uuid::Uuid::new_v4());
    for (credential, data) in [(&other, &report), (&token, &wrong)] {
        let reply: Value = test::call_and_read_body_json(&app, request(credential, data)).await;
        assert_eq!(reply, json!({"delivered":false}));
    }
    for _ in 0..2 {
        let reply: Value = test::call_and_read_body_json(&app, request(&token, &report)).await;
        assert_eq!(reply, json!({"delivered":true}));
    }
    assert_eq!(count.load(Ordering::SeqCst), 1);
    // Replays keep their original receipt after admission closes. A different
    // run must be acknowledged as unavailable, so the daemon can retire it.
    let mut exhausted = limits;
    exhausted.super_agent_tokens = Some(0);
    store
        .update_plan_limits(&user.id, Plan::Free, exhausted)
        .await
        .unwrap();
    let mut denied = report.clone();
    denied["runId"] = json!(uuid::Uuid::new_v4());
    for (data, delivered) in [(&report, true), (&denied, false)] {
        let response = test::call_service(&app, request(&token, data)).await;
        assert_eq!(response.status(), StatusCode::OK);
        let reply: Value = test::read_body_json(response).await;
        assert_eq!(reply, json!({"delivered":delivered}));
    }
    assert_eq!(count.load(Ordering::SeqCst), 1);
    store
        .update_plan_limits(&user.id, Plan::Free, limits)
        .await
        .unwrap();
    let mut retry = report.clone();
    retry["facts"] = json!({"turnId":"31","state":"completed","outcome":"reported_failure","report":"Three tests failed"});
    for data in [&retry, &report, &retry] {
        let reply: Value = test::call_and_read_body_json(&app, request(&token, data)).await;
        assert_eq!(reply, json!({"delivered":true}));
    }
    assert_eq!(count.load(Ordering::SeqCst), 2);
    drop(app);
    stop.stop(true).await;
    store.close().await.unwrap();
    db.close().await;
}
