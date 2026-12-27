use super::*;

// The gateway supplies both credentials. Eve keeps only the sender's authenticated
// attributes on its forwarded principal, not on the model's tool arguments.
#[derive(Default)]
struct Eve {
    attributes: Mutex<Value>,
    lines: Mutex<Vec<String>>,
}

async fn admit(req: HttpRequest, body: web::Json<Value>, eve: web::Data<Eve>) -> HttpResponse {
    check_secret(&req);
    let header = |name: &str| {
        req.headers()
            .get(name)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned()
    };
    if header("x-deskfleet-message-origin") == "worker" {
        assert!(header("x-deskfleet-user-request-key").is_empty());
        assert!(header("x-deskfleet-user-request-hash").is_empty());
        return HttpResponse::Accepted().json(json!({"deliveryId":uuid::Uuid::new_v4()}));
    }
    assert_eq!(header("x-deskfleet-message-origin"), "user");
    let sender: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(header(SENDER_HEADER)).unwrap()).unwrap();
    let key = header("x-deskfleet-user-request-key");
    assert_eq!(body["idempotencyKey"], key);
    *eve.attributes.lock().unwrap() = json!({
        "loginId":header("x-deskfleet-login-id"),
        "teamId":header("x-deskfleet-team-id"),
        "sessionId":header("x-deskfleet-session-id"),
        "userRequestKey":key,
        "userRequestHash":header("x-deskfleet-user-request-hash"),
    });
    let delivery = uuid::Uuid::new_v4();
    let parts: Vec<Value> = body["message"]
        .as_array()
        .unwrap()
        .iter()
        .map(|part| json!({"kind":"text","text":part["text"]}))
        .collect();
    let mut lines = eve.lines.lock().unwrap();
    lines.push(
        json!({"facts":[{"type":"delivery.admitted","data":{
            "deliveryId":delivery,"principal":{"type":"user","id":sender["id"]},
        }}]})
        .to_string(),
    );
    lines.push(
        json!({"facts":[{"type":"delivery.consumed","data":{
            "deliveryId":delivery,"parts":parts,
        }}]})
        .to_string(),
    );
    HttpResponse::Accepted().json(json!({"deliveryId":delivery}))
}

async fn call(
    owner: &Conversation<'_>,
    attributes: &Value,
    arguments: &Value,
) -> std::result::Result<Value, String> {
    let principal = json!({"current":{
        "authenticator":"deskfleet","principalType":"user","principalId":owner.user,
        "attributes":attributes
    }});
    let request = test::TestRequest::post()
        .uri("/api/super-agent/mcp")
        .insert_header(("Authorization", "Bearer fixture-secret"))
        .insert_header((
            "eve-forwarded-principal",
            URL_SAFE_NO_PAD.encode(principal.to_string()),
        ))
        .set_json(
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                "name":"deskfleet_team_objective","arguments":arguments
            }}),
        )
        .to_request();
    let app = test::init_service(
        App::new()
            .app_data(owner.state.clone())
            .configure(crate::configure),
    )
    .await;
    let body: Value = test::call_and_read_body_json(&app, request).await;
    let text = body["result"]["content"][0]["text"].as_str().unwrap();
    if body["result"]["isError"] == true {
        return Err(text.into());
    }
    Ok(serde_json::from_str(text).unwrap())
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_hosted_objective_binds_human_delivery_and_retries_on_another_machine() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = listener.local_addr().unwrap();
    let eve = web::Data::new(Eve::default());
    let inbox = eve.clone();
    let server = HttpServer::new(move || {
        App::new()
            .app_data(inbox.clone())
            .route("/eve/v1/session/cloud", web::post().to(admit))
            .route(
                "/eve/v1/session/cloud/stream",
                web::get().to(|req: HttpRequest, eve: web::Data<Eve>| async move {
                    check_secret(&req);
                    assert!(req.query_string().contains("follow=false"));
                    let lines = eve.lines.lock().unwrap();
                    // Simulate a queued message admitted earlier than the tail.
                    let start = if req.query_string().contains("startIndex=-") {
                        1
                    } else {
                        0
                    };
                    HttpResponse::Ok()
                        .content_type("application/x-ndjson")
                        .body(lines[start..].join("\n"))
                }),
            )
    })
    .workers(1)
    .listen(listener)
    .unwrap()
    .run();
    let stop = server.handle();
    actix_web::rt::spawn(server);
    let (db, state, sdk) = fixture_state(endpoint).await;
    let state = web::Data::new(state);
    let store = &state.store;
    let user = store
        .verified_user("delivery@fixture.test", "Owner")
        .await
        .unwrap();
    store.grant_site_admin(&user.id).await.unwrap();
    let mut limits = store.plan_limits(Plan::Free).await.unwrap();
    limits.super_agent_tokens = Some(100);
    store
        .update_plan_limits(&user.id, Plan::Free, limits)
        .await
        .unwrap();
    let raw = store.new_session(&user.id).await.unwrap();
    let login = store
        .delegated_login(raw["sessionId"].as_str().unwrap())
        .await
        .unwrap();
    let team = store.create_team(&user.id, "Delivery").await.unwrap();
    sdk.override_gate(rollout::GATE, true, Some(&team.id));
    store.bind_cloud_session(&team.id, "cloud").await.unwrap();
    let mut machines = vec![];
    for name in ["first", "replacement"] {
        machines.push(
            store
                .enroll(
                    &user.id,
                    &team.id,
                    name,
                    &uuid::Uuid::new_v4().to_string(),
                    "1",
                    json!({}),
                    &secret(),
                )
                .await
                .unwrap(),
        );
    }
    let first = &machines[0].0;
    let replacement = &machines[1].0;
    let (journal, task) = target(&state, replacement, false).await;
    let owner = Conversation {
        state: &state,
        user: &user.id,
        login: &login.id,
        team: &team.id,
        device: &crate::api::actor(&login).device_id,
        session: "cloud",
        machine: None,
    };

    let message: Message = serde_json::from_value(json!([
        {"type":"text","text":"修复解析器。"},
        {"type":"text","text":"保留空格  和换行\n。"}
    ]))
    .unwrap();
    let key = request_key(&user.id, &team.id, &uuid::Uuid::new_v4().to_string()).unwrap();
    deliver(&state, &team.id, "cloud", &login, &key, &message, true)
        .await
        .unwrap();
    let attributes = eve.attributes.lock().unwrap().clone();
    assert_eq!(
        attributes["userRequestHash"],
        human_request_hash("修复解析器。\n保留空格  和换行\n。")
    );
    let id = uuid::Uuid::new_v4().to_string();
    let create = json!({
        "action":"create","objectiveId":id,"criteria":"Fix parser","sharedConstraints":["保留空格  和换行\n"],
        "assignments":[{"key":"fix","role":"work","scope":"Fix","provider":"codex",
            "machineId":first.machine_id,"workspaceId":"1","dependsOn":[],"required":true}]
    });
    let mut forged = create.clone();
    forged["sharedConstraints"] = json!(["invented"]);
    forged["userRequest"] = json!("invented");
    forged["trustedUserRequestHash"] = json!(human_request_hash("invented"));
    let mut worker = attributes.clone();
    worker.as_object_mut().unwrap().remove("userRequestHash");
    worker.as_object_mut().unwrap().remove("userRequestKey");
    assert!(call(&owner, &worker, &forged).await.is_err());
    assert!(call(&owner, &attributes, &forged).await.is_err());
    let mut wrong = attributes.clone();
    wrong["userRequestHash"] = json!(human_request_hash("other"));
    assert!(call(&owner, &wrong, &create).await.is_err());
    let initial = call(&owner, &attributes, &create).await.unwrap();
    assert_eq!(
        initial["commands"][0]["arguments"]["machineId"],
        first.machine_id
    );
    assert_eq!(
        call(&owner, &attributes, &create).await.unwrap()["commands"],
        initial["commands"]
    );

    let revision: Message =
        serde_json::from_value(json!([{"type":"text","text":"只跑单元测试"}])).unwrap();
    let key = request_key(&user.id, &team.id, &uuid::Uuid::new_v4().to_string()).unwrap();
    deliver(&state, &team.id, "cloud", &login, &key, &revision, true)
        .await
        .unwrap();
    let attributes = eve.attributes.lock().unwrap().clone();
    let revise = json!({"action":"revise","objectiveId":id,"expectedRevision":1,
        "criteria":"Test parser","sharedConstraints":["只跑单元测试"]});
    assert!(call(&owner, &worker, &revise).await.is_err());
    let revised = call(&owner, &attributes, &revise).await.unwrap();
    assert_eq!(revised["revision"], 2);
    let retry = json!({"action":"retry","objectiveId":id,"assignmentKey":"fix",
        "machineId":replacement.machine_id,"workspaceId":"2","provider":"codex"});
    let ready = call(&owner, &attributes, &retry).await.unwrap();
    let command = &ready["commands"][0];
    assert_eq!(command["arguments"]["machineId"], replacement.machine_id);
    assert_eq!(command["arguments"]["workspaceId"], "2");
    assert!(owner.dispatch(&id, &revised["commands"][0]).await.is_err());
    let receipt = owner.dispatch(&id, command).await.unwrap();
    assert_eq!(receipt["machineId"], replacement.machine_id);
    assert_eq!(receipt["sessionId"], "worker");
    let request = receipt["requestId"].as_str().unwrap();
    let sent = journal.lock().unwrap().inputs[request].clone();
    assert!(
        sent["prompt"]
            .as_str()
            .unwrap()
            .contains("保留空格  和换行")
    );
    assert!(sent["prompt"].as_str().unwrap().contains("只跑单元测试"));

    // Retrying a completed branch on the same target should send to its
    // original worker rather than allocate another Session.
    let coder = Conversation {
        session: "worker",
        machine: Some((&replacement.machine_id, &machines[1].1)),
        ..owner
    };
    coder
        .report(&owner, &receipt["requestId"], "delivered")
        .await;
    let again = call(&owner, &attributes, &retry).await.unwrap();
    let next = &again["commands"][0];
    assert_eq!(next["tool"], "deskfleet_remote_session_send");
    assert_eq!(next["arguments"]["supersedesRequestId"], request);
    let submit = owner.dispatch(&id, next).await.unwrap();
    assert_eq!(submit["sessionId"], "worker");
    assert_eq!(submit["inputId"], "103");
    assert_eq!(owner.dispatch(&id, next).await.unwrap(), submit);
    assert_eq!(journal.lock().unwrap().inputs.len(), 2);
    owner
        .objective(&id, "stop", json!({"expectedRevision":revised["revision"]}))
        .await;
    assert!(owner.dispatch(&id, next).await.is_err());
    task.abort();
    store.close().await.unwrap();
    stop.stop(true).await;
    db.close().await;
}
