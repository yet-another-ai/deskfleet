use super::*;
use deskfleet_control_store::{MachineRegistration, secret};
use deskfleet_protocol::control::{ControlMessage, RemoteMcpOperation as Op};
use std::{collections::HashMap, sync::Mutex};

/// Records the effect before returning its receipt, like the target daemon journal.
/// The first implementation receipt for each request is deliberately lost.
async fn target(
    state: &AppState,
    registration: &MachineRegistration,
    lose_receipt: bool,
) -> (
    Arc<Mutex<HashMap<String, Value>>>,
    tokio::task::JoinHandle<()>,
) {
    let inputs = Arc::new(Mutex::new(HashMap::new()));
    let journal = Arc::clone(&inputs);
    let (out, mut incoming) = crate::hub::outbox::testing::channel(32);
    let (shutdown, _) = tokio::sync::watch::channel(None);
    let id = registration.id.clone();
    state
        .hub
        .add_daemon(
            &id,
            &registration.team_id,
            &registration.machine_id,
            "objective",
            out,
            shutdown,
        )
        .await
        .unwrap();
    let hub = state.hub.clone();
    let task = tokio::spawn(async move {
        while let Some(message) = incoming.recv().await {
            let ControlMessage::Request {
                id: rpc, params, ..
            } = message
            else {
                continue;
            };
            let args = &params["arguments"];
            let result = match params["operation"].as_str() {
                Some("sessionCreate" | "sessionSend") => {
                    let request = args["requestId"].as_str().unwrap().to_owned();
                    let mut journal = journal.lock().unwrap();
                    let first = !journal.contains_key(&request);
                    let input = journal.entry(request).or_insert_with(|| args.clone());
                    assert_eq!(input, args, "retry must replay the exact instruction");
                    if first && lose_receipt {
                        Err(ApiError::bad(
                            "test transport dropped the committed receipt",
                        ))
                    } else {
                        Ok(
                            json!({"session":{"id":"worker"},"delegationReceipt":{"sessionId":"worker","inputId":"101"}}),
                        )
                    }
                }
                Some("sessionAssignmentStop") => Ok(
                    json!({"status": if journal.lock().unwrap().contains_key(args["requestId"].as_str().unwrap()) { "stopped" } else { "not_dispatched" }}),
                ),
                Some("sessionExchangeDelivery") if args["proof"]["reportPage"].is_object() => {
                    let page = &args["proof"]["reportPage"];
                    let original =
                        format!("{}\n2. Use the source journal fixture.", "z".repeat(9000));
                    let index = page["offset"]
                        .as_u64()
                        .map(|n| n as usize)
                        .unwrap_or_else(|| {
                            page["terms"]
                                .as_array()
                                .and_then(|terms| {
                                    terms
                                        .iter()
                                        .filter_map(|term| {
                                            original.to_lowercase().find(term.as_str()?)
                                        })
                                        .min()
                                })
                                .unwrap_or(0)
                                .saturating_sub(100)
                        });
                    Ok(
                        json!({"found":true,"offset":index,"text":original.chars().skip(index).take(6000).collect::<String>()}),
                    )
                }
                Some("sessionExchangeDelivery") => {
                    Ok(json!({"authorized":true,"sessionId":"worker","inputId":"102"}))
                }
                _ => Ok(json!({"session":{"id":"worker"}})),
            };
            hub.response(&id, "objective", &rpc, result).await;
        }
    });
    (inputs, task)
}

struct Conversation<'a> {
    state: &'a web::Data<AppState>,
    user: &'a str,
    login: &'a str,
    device: &'a str,
    team: &'a str,
    session: &'a str,
    machine: Option<(&'a str, &'a str)>,
}

impl Conversation<'_> {
    async fn call(
        &self,
        name: &str,
        op: Op,
        target: Option<&str>,
        mut args: Value,
    ) -> std::result::Result<Value, String> {
        // The test adapters play the same trusted roles as the machine daemon
        // and Eve channel. Tool arguments alone cannot assert user authorship.
        let user_request_hash = args["userRequest"]
            .as_str()
            .map(crate::cloud_agent::human_request_hash);
        let request = if let Some((_, token)) = self.machine {
            if let Some(hash) = &user_request_hash {
                args["trustedUserRequestHash"] = json!(hash);
            }
            test::TestRequest::post()
                .uri("/api/daemon/mcp")
                .insert_header(("Authorization", format!("Bearer {token}")))
                .set_json(
                    json!({"sessionId":self.session,"userId":self.user,"deviceId":self.device,
                    "operation":op,"machineId":target,"arguments":args}),
                )
        } else {
            if let Some(target) = target {
                args["machineId"] = json!(target);
            }
            let mut principal = json!({"authenticator":"deskfleet","principalType":"user","principalId":self.user,
                "attributes":{"loginId":self.login,"teamId":self.team,"sessionId":self.session}});
            if let Some(hash) = user_request_hash {
                principal["attributes"]["userRequestHash"] = json!(hash);
            }
            test::TestRequest::post().uri("/api/super-agent/mcp")
                .insert_header(("Authorization","Bearer fixture-secret"))
                .insert_header(("eve-forwarded-principal",URL_SAFE_NO_PAD.encode(json!({"current":principal}).to_string())))
                .set_json(json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":args}}))
        };
        let app = test::init_service(
            App::new()
                .app_data(self.state.clone())
                .configure(crate::configure),
        )
        .await;
        let response = test::call_service(&app, request.to_request()).await;
        let status = response.status();
        let body: Value = test::read_body_json(response).await;
        if !status.is_success() {
            return Err(format!("{status} {body}"));
        }
        if self.machine.is_some() {
            return Ok(body);
        }
        if body["result"]["isError"] == true || !body["error"].is_null() {
            return Err(body.to_string());
        }
        serde_json::from_str(
            body["result"]["content"][0]["text"]
                .as_str()
                .expect("MCP tool result"),
        )
        .map_err(|e| e.to_string())
    }

    async fn objective(&self, id: &str, action: &str, mut args: Value) -> Value {
        args["objectiveId"] = json!(id);
        args["action"] = json!(action);
        self.call("deskfleet_team_objective", Op::TeamObjective, None, args)
            .await
            .unwrap()
    }

    async fn assign(&self, command: &Value) -> std::result::Result<Value, String> {
        let mut args = command["arguments"].clone();
        let machine = args.as_object_mut().unwrap().remove("machineId").unwrap();
        self.call(
            "deskfleet_remote_session_create",
            Op::SessionCreate,
            machine.as_str(),
            args,
        )
        .await
    }

    async fn report(&self, owner: &Conversation<'_>, request: &Value, verdict: &str) -> Value {
        let mut address =
            json!({"teamId":owner.team,"sessionId":owner.session,"kind":"superAgent"});
        if let Some((machine, _)) = owner.machine {
            address["machineId"] = json!(machine);
        }
        let evidence = json!({"verdict":verdict,"artifact":"commit-a01","conclusion":format!("{verdict} fixture output"),
            "references":[format!("{}:worker/turn-2",self.machine.unwrap().0)]});
        let report = format!("Work complete\n\n```deskfleet-result\n{evidence}\n```");
        self.call(
            "",
            Op::SessionResult,
            None,
            json!({"owner":address,"requestId":request,"turnId":"2",
            "turnState":"completed","inputId":"101","result":report}),
        )
        .await
        .unwrap()
    }
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_objective_cross_machine_review_survives_disconnect_and_replay() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = listener.local_addr().unwrap();
    let received = web::Data::new(Mutex::new(Vec::<Value>::new()));
    let inbox = received.clone();
    let server = HttpServer::new(move || {
        App::new().app_data(inbox.clone()).route(
            "/eve/v1/session/cloud",
            web::post().to(
                |req: HttpRequest,
                 body: web::Json<Value>,
                 messages: web::Data<Mutex<Vec<Value>>>| async move {
                    check_secret(&req);
                    messages.lock().unwrap().push(body.into_inner());
                    HttpResponse::Accepted().json(json!({"deliveryId":uuid::Uuid::new_v4()}))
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
    let (db, state, sdk) = fixture_state(endpoint).await;
    let state = web::Data::new(state);
    let store = &state.store;
    let user = store
        .verified_user("objective@fixture.test", "Owner")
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
    let actor = crate::api::actor(&login);
    let team = store.create_team(&user.id, "Objective").await.unwrap();
    sdk.override_gate(rollout::GATE, true, Some(&team.id));
    store.bind_cloud_session(&team.id, "cloud").await.unwrap();
    let mut machines = Vec::new();
    for name in ["implementer", "reviewer", "coordinator"] {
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
    let [
        (implementation, imp_token),
        (review, rev_token),
        (byoa, byoa_token),
    ] = machines.as_slice()
    else {
        unreachable!()
    };
    store
        .register_super_agent_machine_session(
            &user.id,
            &team.id,
            &serde_json::from_value(json!({
        "machineId":byoa.machine_id,"sessionId":"byoa","providerId":"codex"}))
            .unwrap(),
        )
        .await
        .unwrap();
    let (imp_journal, imp_task) = target(&state, implementation, true).await;
    let (rev_journal, rev_task) = target(&state, review, false).await;
    let (_, owner_task) = target(&state, byoa, false).await;
    let cloud = Conversation {
        state: &state,
        user: &user.id,
        login: &login.id,
        device: &actor.device_id,
        team: &team.id,
        session: "cloud",
        machine: None,
    };
    let own = Conversation {
        session: "byoa",
        machine: Some((&byoa.machine_id, byoa_token)),
        ..cloud
    };
    let coder = Conversation {
        session: "worker",
        machine: Some((&implementation.machine_id, imp_token)),
        ..cloud
    };
    let reviewer = Conversation {
        session: "worker",
        machine: Some((&review.machine_id, rev_token)),
        ..cloud
    };
    for (index, owner) in [&cloud, &own].into_iter().enumerate() {
        let id = uuid::Uuid::new_v4().to_string();
        let constraint = "Use fixtures/orders.json";
        let request = format!("Fix the parser, then verify it independently. {constraint}.");
        let assignments = json!([
            {"key":"fix","scope":"Edit the parser","role":"implement","machineId":implementation.machine_id,"workspaceId":"1","provider":"codex","dependsOn":[],"required":true},
            {"key":"review","scope":"Verify the revision","role":"verify","machineId":review.machine_id,"workspaceId":"1","provider":"codex","dependsOn":["fix"],"required":true}
        ]);
        owner.objective(&id,"create",json!({"userRequest":request,"criteria":"Parser handles orders","sharedConstraints":[constraint],"assignments":assignments})).await;
        let ready = owner.objective(&id, "advance", json!({})).await;
        let commands = ready["commands"].as_array().unwrap();
        assert_eq!(commands.len(), 1, "review depends on a delivered revision");
        let fix = &commands[0];
        assert!(
            fix["arguments"]["prompt"]
                .as_str()
                .unwrap()
                .contains(constraint)
        );
        assert!(owner.assign(fix).await.unwrap_err().contains("dropped"));
        let (one, two) = tokio::join!(owner.assign(fix), owner.assign(fix));
        assert_eq!(one.unwrap(), two.unwrap());
        assert_eq!(imp_journal.lock().unwrap().len(), index + 1);
        coder
            .report(owner, &fix["arguments"]["requestId"], "delivered")
            .await;
        let ready = owner.objective(&id, "advance", json!({})).await;
        let verify = &ready["commands"][0];
        let text = verify["arguments"]["prompt"].as_str().unwrap();
        assert!(
            text.contains("commit-a01") && text.contains(constraint),
            "{text}"
        );
        owner.assign(verify).await.unwrap();
        let question = reviewer.call("deskfleet_session_ask",Op::SessionAsk,Some(&implementation.machine_id),
            json!({"requestId":uuid::Uuid::new_v4(),"sessionId":"worker","question":"Which fixture line shows the repaired record?",
                "waitContext":{"inputId":"101","turnId":"1"}})).await.unwrap();
        let reply =
            json!({"questionId":question["exchangeId"],"answer":"Line 43 of fixtures/orders.json"});
        // Independent HTTP requests simulate closing the initiating client and reconnecting.
        for _ in 0..2 {
            coder
                .call(
                    "deskfleet_session_reply",
                    Op::SessionReply,
                    None,
                    reply.clone(),
                )
                .await
                .unwrap();
        }
        let waits = reviewer
            .call("deskfleet_session_waits", Op::SessionWaits, None, json!({}))
            .await
            .unwrap();
        assert!(
            waits
                .as_array()
                .unwrap()
                .iter()
                .any(|w| w["answer"] == reply["answer"] && w["status"] == "answered")
        );
        for _ in 0..2 {
            reviewer
                .report(owner, &verify["arguments"]["requestId"], "verified")
                .await;
        }
        owner.objective(&id, "advance", json!({})).await;
        let conclusion = "The delivered parser revision passes independent verification.";
        let accept = json!({"expectedRevision":1,"conclusion":conclusion});
        let done = owner.objective(&id, "accept", accept.clone()).await;
        assert_eq!(done["status"], "accepted", "{done}");
        assert_eq!(done["newConclusion"], true);
        let replay = owner.objective(&id, "accept", accept).await;
        assert_eq!(replay["newConclusion"], false);
        assert_eq!(replay["conclusion"], done["conclusion"]);
        assert_eq!(replay["assignments"], done["assignments"]);
        assert!(done.to_string().contains("commit-a01"));
        assert_eq!(rev_journal.lock().unwrap().len(), index + 1);
    }
    assert_eq!(
        received.lock().unwrap().len(),
        2,
        "one hosted wake per assignment"
    );
    for owner in [&cloud, &own] {
        for dispatched in [false, true] {
            let id = uuid::Uuid::new_v4().to_string();
            let assignments = json!([
                {"key":"fix","scope":"Edit the parser","role":"implement","machineId":implementation.machine_id,"workspaceId":"1","provider":"codex","dependsOn":[],"required":true},
                {"key":"verify","scope":"Test the parser","role":"verify","machineId":review.machine_id,"workspaceId":"2","provider":"codex","dependsOn":["fix"],"required":true}
            ]);
            let ready = owner.objective(&id,"create",json!({"userRequest":"Fix and independently verify parser","criteria":"Parser handles orders","assignments":assignments,"sharedConstraints":[]})).await;
            let fetched = &ready["commands"][0];
            let request = &fetched["arguments"]["requestId"];
            if dispatched {
                assert!(owner.assign(fetched).await.unwrap_err().contains("dropped"));
            }
            let size = imp_journal.lock().unwrap().len();
            let stopped = owner.objective(&id, "stop", json!({})).await;
            assert_eq!(stopped["status"], "stopped");
            let status = if dispatched {
                "stopped"
            } else {
                "not_dispatched"
            };
            assert_eq!(
                stopped["assignments"][0]["attempts"][0]["stopStatus"], status,
                "{stopped}"
            );
            assert!(
                owner.assign(fetched).await.is_err(),
                "a command fetched before stop must be fenced at dispatch"
            );
            assert_eq!(imp_journal.lock().unwrap().len(), size);
            if dispatched {
                coder.report(owner, request, "delivered").await;
                let waits = owner
                    .call("deskfleet_session_waits", Op::SessionWaits, None, json!({}))
                    .await
                    .unwrap();
                let wait = waits
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|w| w["requestId"] == *request)
                    .unwrap();
                assert_eq!(wait["status"], "stopped");
                assert!(
                    wait["answer"].as_str().unwrap().contains("commit-a01"),
                    "late evidence stays inspectable"
                );
            }
            let replay = owner.objective(&id, "advance", json!({})).await;
            assert_eq!(replay["status"], "stopped");
            assert_eq!(replay["commands"], json!([]));
            assert!(owner.call("deskfleet_team_objective",Op::TeamObjective,None,
                json!({"action":"accept","objectiveId":id,"expectedRevision":1,"conclusion":"stale"})).await.is_err());
        }
    }
    assert_eq!(
        received.lock().unwrap().len(),
        2,
        "late stopped results do not wake the hosted owner"
    );
    // Both ordinary and truncated reports can contain the same reference even
    // when they came from independent objectives in the same conversation.
    for owner in [&cloud, &own] {
        let mut first_objective = Value::Null;
        let mut first_report = Value::Null;
        for (index, worker) in [(&coder, implementation), (&reviewer, review)]
            .into_iter()
            .enumerate()
        {
            let id = uuid::Uuid::new_v4().to_string();
            let assignments = json!([{"key":"proposal","scope":"Evaluate the alternatives","role":"work",
                "machineId":worker.1.machine_id,"workspaceId":"1","provider":"codex","dependsOn":[],"required":true}]);
            let ready = owner.objective(&id, "create", json!({"userRequest":"Compare the options",
                "criteria":"Return retrievable evidence","sharedConstraints":[],"assignments":assignments})).await;
            let cmd = &ready["commands"][0];
            let _ = owner.assign(cmd).await;
            owner.assign(cmd).await.unwrap();
            let mut address =
                json!({"teamId":owner.team,"sessionId":owner.session,"kind":"superAgent"});
            if let Some((machine, _)) = owner.machine {
                address["machineId"] = json!(machine);
            }
            let mut input = json!({"owner":address,"requestId":cmd["arguments"]["requestId"],
                "turnId":"2","inputId":"101","turnState":"completed","result":"2. Choose the alternative implementation."});
            if index == 0 {
                first_report = cmd["arguments"]["requestId"].clone();
                first_objective = json!(id);
                input["history"] = json!({"afterSeq":"1","throughSeq":"900"});
                input["result"] = json!("The bounded report ending omits the alternatives.");
            }
            worker
                .0
                .call("", Op::SessionResult, None, input)
                .await
                .unwrap();
        }
        let found = owner
            .call(
                "deskfleet_team_objective",
                Op::TeamObjective,
                None,
                json!({"action":"report","query":"second option"}),
            )
            .await
            .unwrap();
        assert_eq!(found["status"], "clarify", "{found}");
        assert_eq!(found["candidates"].as_array().unwrap().len(), 2);
        assert!(
            found["candidates"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["objectiveId"] == first_objective && r["reportId"] == first_report)
        );
        let chosen = owner
            .call(
                "deskfleet_team_objective",
                Op::TeamObjective,
                None,
                json!({"action":"report","reportId":first_report,"offset":8990}),
            )
            .await
            .unwrap();
        assert!(
            chosen["text"]
                .as_str()
                .unwrap()
                .contains("Use the source journal fixture")
        );
        let selected = json!({"objectiveId":first_objective,"reportId":first_report,"offset":8990});
        let id = uuid::Uuid::new_v4().to_string();
        let assignment = json!([{"key":"followup","scope":"Apply the selected option","role":"work","machineId":implementation.machine_id,
            "workspaceId":"1","provider":"codex","dependsOn":[],"required":true,"sourceReports":[selected]}]);
        let next = owner.objective(&id, "create", json!({"userRequest":"Use the source journal proposal",
            "criteria":"Complete the selected option","sharedConstraints":[],"assignments":assignment})).await;
        let prompt = next["commands"][0]["arguments"]["prompt"].as_str().unwrap();
        assert!(
            prompt.contains("Use the source journal fixture")
                && prompt.contains(first_report.as_str().unwrap())
        );
        assert!(!prompt.contains("alternative implementation"));
    }
    for task in [imp_task, rev_task, owner_task] {
        task.abort();
    }
    store.close().await.unwrap();
    stop.stop(true).await;
    db.close().await;
}
