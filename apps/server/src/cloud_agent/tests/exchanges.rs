use super::*;
use crate::remote_mcp::{Source, dispatch};
use deskfleet_control_store::{MachineRegistration, secret};
use deskfleet_protocol::control::{ControlMessage, RemoteMcpOperation as Op};
use std::sync::{Mutex, atomic::AtomicBool};

pub(super) async fn registration(
    store: &deskfleet_control_store::ControlStore,
    user: &str,
    team: &str,
    identity: &str,
) -> MachineRegistration {
    store
        .enroll(
            user,
            team,
            "collaboration",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            identity,
        )
        .await
        .unwrap()
        .0
}

pub(super) async fn daemon(
    state: &AppState,
    m: &MachineRegistration,
    allowed: Arc<AtomicBool>,
    messages: Arc<Mutex<Vec<Value>>>,
) -> tokio::task::JoinHandle<()> {
    let (send, mut receive) = crate::hub::outbox::testing::channel(32);
    let (shutdown, _) = tokio::sync::watch::channel(None);
    state
        .hub
        .add_daemon(&m.id, &m.team_id, &m.machine_id, "exchange", send, shutdown)
        .await
        .unwrap();
    let hub = state.hub.clone();
    let id = m.id.clone();
    tokio::spawn(async move {
        while let Some(message) = receive.recv().await {
            if let ControlMessage::Request {
                id: rpc_id, params, ..
            } = message
            {
                let result = if allowed.load(Ordering::SeqCst) {
                    if params["arguments"]["text"].is_string() {
                        messages.lock().unwrap().push(params.clone());
                    }
                    if params["arguments"]["proof"]["elicitationId"].is_string() {
                        Ok(
                            json!({"message":"Which fixture?", "requestedSchema":{"type":"object", "properties":{"fixture":{"type":"string"}}}}),
                        )
                    } else {
                        Ok(json!({"session":{"id":"worker"}}))
                    }
                } else {
                    Err(ApiError::forbidden())
                };
                hub.response(&id, "exchange", &rpc_id, result).await;
            }
        }
    })
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_cross_session_exchanges_return_once_to_hosted_and_byoa() {
    let received = web::Data::new(Mutex::new(Vec::<Value>::new()));
    let upstream = received.clone();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = HttpServer::new(move || {
        App::new().app_data(upstream.clone()).route(
            "/eve/v1/session/cloud",
            web::post().to(
                |req: HttpRequest,
                 body: web::Json<Value>,
                 messages: web::Data<Mutex<Vec<Value>>>| async move {
                    check_secret(&req);
                    assert_eq!(
                        req.headers().get("x-deskfleet-message-origin").unwrap(),
                        "worker"
                    );
                    messages.lock().unwrap().push(body.into_inner());
                    HttpResponse::Accepted()
                        .json(json!({"deliveryId":uuid::Uuid::new_v4().to_string()}))
                },
            ),
        )
    })
    .workers(1)
    .listen(listener)
    .unwrap()
    .run();
    let stop = server.handle();
    actix_web::rt::spawn(server);
    let (database, state, sdk) = fixture_state(address).await;
    let state = web::Data::new(state);
    let store = state.store.clone();
    let user = store
        .verified_user("exchange@fixture.test", "A")
        .await
        .unwrap();
    store.grant_site_admin(&user.id).await.unwrap();
    let mut limits = store.plan_limits(Plan::Free).await.unwrap();
    limits.super_agent_tokens = Some(100);
    store
        .update_plan_limits(&user.id, Plan::Free, limits)
        .await
        .unwrap();
    let raw_login = store.new_session(&user.id).await.unwrap();
    let login = store
        .delegated_login(raw_login["sessionId"].as_str().unwrap())
        .await
        .unwrap();
    let actor = crate::api::actor(&login);
    let team = store.create_team(&user.id, "Team").await.unwrap();
    let other = store.create_team(&user.id, "Other team").await.unwrap();
    store.bind_cloud_session(&team.id, "cloud").await.unwrap();
    sdk.override_gate(rollout::GATE, true, Some(&team.id));
    let machine_identity = secret();
    let worker = registration(&store, &user.id, &team.id, &machine_identity).await;
    let wrong = registration(&store, &user.id, &other.id, &machine_identity).await;
    assert_eq!(worker.machine_id, wrong.machine_id);
    let byoa = registration(&store, &user.id, &team.id, &secret()).await;
    let consent = Arc::new(AtomicBool::new(true));
    let deliveries = Arc::new(Mutex::new(Vec::new()));
    let worker_task = daemon(&state, &worker, consent.clone(), deliveries.clone()).await;
    let coordinator_task = daemon(
        &state,
        &byoa,
        Arc::new(AtomicBool::new(true)),
        deliveries.clone(),
    )
    .await;
    let cloud = || Source {
        team_id: &team.id,
        machine_id: None,
        session_id: "cloud",
        super_agent: true,
        login_id: Some(&login.id),
    };
    let coordinator = || Source {
        team_id: &team.id,
        machine_id: Some(&byoa.machine_id),
        session_id: "coordinator",
        super_agent: true,
        login_id: None,
    };
    let source = || Source {
        team_id: &team.id,
        machine_id: Some(&worker.machine_id),
        session_id: "worker",
        super_agent: false,
        login_id: None,
    };
    let foreign = || Source {
        team_id: &other.id,
        machine_id: Some(&wrong.machine_id),
        session_id: "worker",
        super_agent: false,
        login_id: None,
    };

    // The caller's turn and HTTP request end before the worker replies.
    let mut questions = vec![];
    for question in ["fixture path?", "fixture revision?"] {
        let answer = dispatch(
            &state,
            cloud(),
            actor.clone(),
            Op::SessionAsk,
            Some(&worker.machine_id),
            &json!({"requestId":uuid::Uuid::new_v4(),"sessionId":"worker","question":question}),
        )
        .await
        .unwrap()
        .into_inner();
        questions.push(answer["exchangeId"].as_str().unwrap().to_owned());
    }
    let reply = |index: usize, answer: &str| json!({"questionId":questions[index],"answer":answer});
    assert!(
        dispatch(
            &state,
            foreign(),
            actor.clone(),
            Op::SessionReply,
            None,
            &reply(0, "wrong Team")
        )
        .await
        .is_err()
    );
    consent.store(false, Ordering::SeqCst);
    assert!(
        dispatch(
            &state,
            source(),
            actor.clone(),
            Op::SessionReply,
            None,
            &reply(1, "rev-2")
        )
        .await
        .is_err()
    );
    let waits = dispatch(
        &state,
        cloud(),
        actor.clone(),
        Op::SessionWaits,
        None,
        &json!({}),
    )
    .await
    .unwrap()
    .into_inner();
    assert!(
        waits
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["exchangeId"] == questions[1]
                && w["status"] == "unavailable"
                && w["answer"].is_null())
    );
    assert!(received.lock().unwrap().is_empty());
    consent.store(true, Ordering::SeqCst);
    for (index, value) in [(1, "rev-2"), (0, "fixtures/order"), (1, "rev-2")] {
        dispatch(
            &state,
            source(),
            actor.clone(),
            Op::SessionReply,
            None,
            &reply(index, value),
        )
        .await
        .unwrap();
    }
    {
        let messages = received.lock().unwrap();
        assert_eq!(messages.len(), 2);
        assert!(
            messages[0]["message"]
                .as_str()
                .unwrap()
                .contains(&questions[1])
        );
        assert!(
            messages[1]["message"]
                .as_str()
                .unwrap()
                .contains(&questions[0])
        );
    }

    for hosted in [true, false] {
        let origin = || if hosted { cloud() } else { coordinator() };
        let request_id = uuid::Uuid::new_v4().to_string();
        let assign = json!({"requestId":request_id,"provider":"codex","prompt":"Check revision"});
        dispatch(
            &state,
            origin(),
            actor.clone(),
            Op::SessionCreate,
            Some(&worker.machine_id),
            &assign,
        )
        .await
        .unwrap();
        if hosted {
            let mut different = assign.clone();
            different["prompt"] = json!("different input");
            assert!(
                dispatch(
                    &state,
                    origin(),
                    actor.clone(),
                    Op::SessionCreate,
                    Some(&worker.machine_id),
                    &different
                )
                .await
                .is_err()
            );
        }
        let mut owner =
            json!({"sessionId":origin().session_id,"teamId":team.id,"kind":"superAgent"});
        if !hosted {
            owner["machineId"] = json!(&byoa.machine_id);
        }
        let input_id = if hosted { "5" } else { "15" };
        let pending = json!({"requestId":request_id, "owner":owner, "inputId":input_id, "turnId":"6", "elicitationId":"form-1"});
        consent.store(false, Ordering::SeqCst);
        assert!(
            dispatch(
                &state,
                source(),
                actor.clone(),
                Op::SessionResult,
                None,
                &pending
            )
            .await
            .is_err()
        );
        consent.store(true, Ordering::SeqCst);
        dispatch(
            &state,
            source(),
            actor.clone(),
            Op::SessionResult,
            None,
            &pending,
        )
        .await
        .unwrap();
        if hosted {
            // A lost worker acknowledgement reuses the original Eve delivery.
            dispatch(
                &state,
                source(),
                actor.clone(),
                Op::SessionResult,
                None,
                &pending,
            )
            .await
            .unwrap();
            let messages = received.lock().unwrap();
            let notice = messages.last().unwrap()["message"].as_str().unwrap();
            assert!(
                notice.contains("deskfleet_remote_session_answer")
                    && notice.contains(&request_id)
                    && notice.contains("form-1")
            );
            assert!(
                notice.contains("Which fixture?")
                    && notice.contains(r#""fixture":{"type":"string"}"#)
            );
        }
        let form_answer = json!({"assignmentRequestId":request_id,"sessionId":"worker",
            "elicitationId":"form-1","content":{"fixture":"orders.csv"}});
        let other_origin = if hosted { coordinator() } else { cloud() };
        assert!(
            dispatch(
                &state,
                other_origin,
                actor.clone(),
                Op::SessionAnswer,
                Some(&worker.machine_id),
                &form_answer
            )
            .await
            .is_err()
        );
        dispatch(
            &state,
            origin(),
            actor.clone(),
            Op::SessionAnswer,
            Some(&worker.machine_id),
            &form_answer,
        )
        .await
        .unwrap();
        let ask=dispatch(&state,source(),actor.clone(),Op::SessionAsk,None,&json!({
            "requestId":uuid::Uuid::new_v4(),"question":"Which artifact is current?",
            "waitContext":{"inputId":input_id,"turnId":"6","assignmentId":request_id,"origin":owner}
        })).await.unwrap().into_inner();
        let mut outcome = json!({"requestId":request_id,"owner":owner,"inputId":input_id,"turnId":"6","result":"Waiting for clarification."});
        let waiting = dispatch(
            &state,
            source(),
            actor.clone(),
            Op::SessionResult,
            None,
            &outcome,
        )
        .await
        .unwrap()
        .into_inner();
        assert_eq!(waiting["status"], "waiting");
        let reply = json!({"questionId":ask["exchangeId"],"answer":"a01"});
        consent.store(false, Ordering::SeqCst);
        assert!(
            dispatch(
                &state,
                origin(),
                actor.clone(),
                Op::SessionReply,
                None,
                &reply
            )
            .await
            .is_err()
        );
        let mut before_delivery = outcome.clone();
        before_delivery["turnId"] = json!("7");
        assert_eq!(
            dispatch(
                &state,
                source(),
                actor.clone(),
                Op::SessionResult,
                None,
                &before_delivery
            )
            .await
            .unwrap()
            .into_inner()["status"],
            "waiting"
        );
        consent.store(true, Ordering::SeqCst);
        dispatch(
            &state,
            origin(),
            actor.clone(),
            Op::SessionReply,
            None,
            &reply,
        )
        .await
        .unwrap();
        outcome["turnId"] = json!("7");
        outcome["result"] = json!("Verified revision a01");
        outcome["turnState"] = json!("completed");
        for _ in 0..2 {
            dispatch(
                &state,
                source(),
                actor.clone(),
                Op::SessionResult,
                None,
                &outcome,
            )
            .await
            .unwrap();
        }
        let replacement = json!({"requestId":uuid::Uuid::new_v4(), "supersedesRequestId": request_id,
            "sessionId":"worker", "prompt":"Check the new revision"});
        dispatch(
            &state,
            origin(),
            actor.clone(),
            Op::SessionSend,
            Some(&worker.machine_id),
            &replacement,
        )
        .await
        .unwrap();
        assert!(
            dispatch(
                &state,
                origin(),
                actor.clone(),
                Op::SessionAnswer,
                Some(&worker.machine_id),
                &form_answer
            )
            .await
            .is_err()
        );
    }
    assert_eq!(received.lock().unwrap().len(), 5);
    assert_eq!(
        deliveries
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["arguments"]["sessionId"] == "coordinator")
            .count(),
        3
    );
    worker_task.abort();
    coordinator_task.abort();
    drop(state);
    store.close().await.unwrap();
    stop.stop(true).await;
    database.close().await;
}
