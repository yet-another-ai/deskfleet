use super::*;
use deskfleet_control_store::{MachineRegistration, secret};
use deskfleet_protocol::control::{ControlMessage, RemoteMcpOperation as Op};
use std::{collections::HashMap, sync::Mutex};
mod input;
mod work;

const CHECKOUT: &str = "0123456789abcdef0123456789abcdef01234567";

#[derive(Default)]
struct WorkerJournal {
    inputs: HashMap<String, Value>,
    stops: usize,
    hold_status: Option<tokio::sync::oneshot::Sender<(String, String, Value)>>,
}

/// Records the effect before returning its receipt, like the target daemon journal.
/// The first implementation receipt for each request is deliberately lost.
async fn target(
    state: &AppState,
    registration: &MachineRegistration,
    lose_receipt: bool,
) -> (Arc<Mutex<WorkerJournal>>, tokio::task::JoinHandle<()>) {
    let inputs = Arc::new(Mutex::new(WorkerJournal::default()));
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
                    let first = !journal.inputs.contains_key(&request);
                    let input = journal
                        .inputs
                        .entry(request)
                        .or_insert_with(|| args.clone());
                    assert_eq!(input, args, "retry must replay the exact instruction");
                    if first && (lose_receipt || args["prompt"] == work::LOST_DISPATCH) {
                        Err(ApiError::bad(
                            "test transport dropped the committed receipt",
                        ))
                    } else if params["operation"] == "sessionSend" {
                        Ok(json!({"sessionId":args["sessionId"],"inputId":"103"}))
                    } else {
                        Ok(
                            json!({"session":{"id":"worker"},"delegationReceipt":{"sessionId":"worker","inputId":"101"}}),
                        )
                    }
                }
                Some("sessionAssignmentStatus") => {
                    let mut journal = journal.lock().unwrap();
                    if let Some(hold) = journal.hold_status.take() {
                        hold.send((id.clone(), rpc, args["requestIds"].clone()))
                            .unwrap();
                        continue;
                    }
                    Ok(Value::Array(args["requestIds"].as_array().unwrap().iter()
                        .filter(|request| journal.inputs.contains_key(request.as_str().unwrap()))
                        .map(|request| {
                            match journal.inputs[request.as_str().unwrap()]["prompt"].as_str() {
                                Some(work::LOST_DISPATCH) => json!({"requestId":request,"sessionId":"worker","status":"working"}),
                                Some(work::MISMATCHED_SESSION) => json!({"requestId":request,"sessionId":"other","status":"waiting"}),
                                _ => json!({"requestId":request,"sessionId":"worker","status":"needs_you","inputKind":"permission"}),
                            }
                        })
                        .collect()))
                }
                Some("sessionAssignmentStop") => {
                    let mut journal = journal.lock().unwrap();
                    journal.stops += 1;
                    let status = match journal.inputs.get_mut(args["requestId"].as_str().unwrap()) {
                        Some(input)
                            if input["prompt"]
                                .as_str()
                                .is_some_and(|s| s.contains("Lose one stop receipt")) =>
                        {
                            input["prompt"] = json!("Retry the fenced stop");
                            "unconfirmed"
                        }
                        Some(_) => "stopped",
                        None => "not_dispatched",
                    };
                    Ok(json!({"status":status}))
                }
                Some("sessionExchangeDelivery") if args["proof"]["reportPage"].is_object() => {
                    if args["proof"]["turnId"] == "missing-journal" {
                        Err(ApiError::bad("The original worker journal is unavailable"))
                    } else {
                        let page = &args["proof"]["reportPage"];
                        let original =
                            format!("{}\n2. Use the source journal fixture.", "z".repeat(9000));
                        let lower = original.to_lowercase();
                        let terms = page["terms"].as_array().unwrap();
                        let matched = terms
                            .iter()
                            .filter_map(|term| lower.find(term.as_str()?))
                            .min();
                        if !terms.is_empty() && matched.is_none() {
                            Ok(json!({"found":false}))
                        } else {
                            let index = page["offset"]
                                .as_u64()
                                .map(|n| n as usize)
                                .unwrap_or_else(|| matched.unwrap_or_default().saturating_sub(100));
                            Ok(
                                json!({"found":true,"offset":index,"text":original.chars().skip(index).take(6000).collect::<String>()}),
                            )
                        }
                    }
                }
                Some("sessionExchangeDelivery") if args["proof"]["checkCheckout"] == true => {
                    Ok(json!({"authorized":true,"checkoutRevision":CHECKOUT}))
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

async fn visible_conclusions(
    state: &web::Data<AppState>,
    token: &str,
    team: &str,
    session: &str,
    machine: Option<&str>,
) -> (u16, Value) {
    visible_resource(state, token, team, session, machine, "conclusions").await
}

async fn visible_resource(
    state: &web::Data<AppState>,
    token: &str,
    team: &str,
    session: &str,
    machine: Option<&str>,
    resource: &str,
) -> (u16, Value) {
    let mut path = format!("/api/teams/{team}/super-agent/sessions/{session}/{resource}");
    if let Some(machine) = machine {
        path.push_str(&format!("?machineId={machine}"));
    }
    let request = test::TestRequest::get()
        .uri(&path)
        .insert_header(("Authorization", format!("Bearer {token}")))
        .to_request();
    let app = test::init_service(
        App::new()
            .app_data(state.clone())
            .configure(crate::configure),
    )
    .await;
    let response = test::call_service(&app, request).await;
    (
        response.status().as_u16(),
        test::read_body_json(response).await,
    )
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
            // Interactive mutations model a human turn. Stored dispatch,
            // reconciliation and status checks still run without this proof.
            let interactive = matches!(
                op,
                Op::SessionCreate | Op::SessionSend | Op::SessionCancel | Op::SessionStop
            ) || op == Op::TeamObjective
                && matches!(args["action"].as_str(), Some("stop" | "retry"));
            if let Some(hash) = user_request_hash
                .or_else(|| interactive.then(|| human_request_hash("Manage this task")))
            {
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

    async fn dispatch(&self, id: &str, command: &Value) -> std::result::Result<Value, String> {
        if self.machine.is_some() {
            return self.assign(command).await;
        }
        self.call(
            "deskfleet_team_objective",
            Op::TeamObjective,
            None,
            json!({"action":"dispatch","objectiveId":id,"requestId":command["arguments"]["requestId"]}),
        ).await
    }

    async fn report(&self, owner: &Conversation<'_>, request: &Value, verdict: &str) -> Value {
        let mut address =
            json!({"teamId":owner.team,"sessionId":owner.session,"kind":"superAgent"});
        if let Some((machine, _)) = owner.machine {
            address["machineId"] = json!(machine);
        }
        let evidence = json!({"verdict":verdict,"artifact":CHECKOUT,"conclusion":format!("{verdict} fixture output"),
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
    let coordinator_identity = secret();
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
                    &if name == "coordinator" {
                        coordinator_identity.clone()
                    } else {
                        secret()
                    },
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
        "machineId":byoa.machine_id,"sessionId":"903","providerId":"codex"}))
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
        session: "903",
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
            {"key":"fix","scope":"Edit the parser","role":"implement","machineId":implementation.machine_id,"workspaceId":"1","provider":"codex","context":"worktree","dependsOn":[],"required":true},
            {"key":"review","scope":"Verify the revision","role":"verify","machineId":review.machine_id,"workspaceId":"1","provider":"codex","context":"worktree","dependsOn":["fix"],"required":true}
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
        if owner.machine.is_none() {
            let invalid = json!({"action":"dispatch","objectiveId":id,
                "requestId":fix["arguments"]["requestId"],"machineId":review.machine_id});
            assert!(
                owner
                    .call("deskfleet_team_objective", Op::TeamObjective, None, invalid)
                    .await
                    .is_err()
            );
            assert!(imp_journal.lock().unwrap().inputs.is_empty());
            assert!(rev_journal.lock().unwrap().inputs.is_empty());
        }
        assert!(
            owner
                .dispatch(&id, fix)
                .await
                .unwrap_err()
                .contains("dropped")
        );
        let (one, two) = tokio::join!(owner.dispatch(&id, fix), owner.dispatch(&id, fix));
        let receipt = one.unwrap();
        assert_eq!(receipt, two.unwrap());
        if owner.machine.is_none() {
            assert_eq!(
                receipt,
                json!({"status":"dispatched","machineId":implementation.machine_id,
                "sessionId":"worker","inputId":"101","objectiveId":id,"requestId":fix["arguments"]["requestId"]})
            );
        }
        assert_eq!(imp_journal.lock().unwrap().inputs.len(), index + 1);
        let token = raw["token"].as_str().unwrap();
        let machine = owner.machine.map(|(machine, _)| machine);
        let (status, work) =
            visible_resource(&state, token, &team.id, owner.session, machine, "work").await;
        assert_eq!(status, 200);
        assert_eq!(work.as_array().unwrap().len(), 1, "{work}");
        assert_eq!(work[0]["objectiveId"], id);
        assert_eq!(work[0]["status"], "needs_you", "{work}");
        assert_eq!(
            work[0]["workers"][0]["machineId"],
            implementation.machine_id
        );
        assert_eq!(work[0]["workers"][0]["sessionId"], "worker");
        assert_eq!(work[0]["workers"][0]["inputKind"], "permission");
        assert_eq!(work[0]["workers"][1]["status"], "planned");
        assert!(!work.to_string().contains(constraint));
        // A repeated report uses the persisted checkout, even though the host
        // only returns the proof when asked on the very first observation.
        for _ in 0..2 {
            coder
                .report(owner, &fix["arguments"]["requestId"], "delivered")
                .await;
        }
        if owner.machine.is_none() {
            assert_eq!(
                rev_journal.lock().unwrap().inputs.len(),
                index + 1,
                "a delivered implementation should release one stored review without a model call"
            );
            assert_eq!(
                owner.dispatch(&id, fix).await.unwrap()["status"],
                "reported"
            );
        }
        let ready = owner.objective(&id, "advance", json!({})).await;
        let verify = &ready["commands"][0];
        assert_eq!(verify["arguments"]["reviewRevision"], CHECKOUT);
        let text = verify["arguments"]["prompt"].as_str().unwrap();
        assert!(
            text.contains(CHECKOUT) && text.contains(constraint),
            "{text}"
        );
        owner.dispatch(&id, verify).await.unwrap();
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
        let (_, work) =
            visible_resource(&state, token, &team.id, owner.session, machine, "work").await;
        assert_eq!(work[0]["status"], "reviewing");
        assert_eq!(
            visible_conclusions(&state, token, &team.id, owner.session, machine).await,
            (200, json!([]))
        );
        // Discard the successful acceptance response, before the provider could
        // write a final chat message. A new client reads the durable conclusion.
        drop(owner.objective(&id, "accept", accept.clone()).await);
        let (status, results) =
            visible_conclusions(&state, token, &team.id, owner.session, machine).await;
        assert_eq!(status, 200);
        assert_eq!(results.as_array().unwrap().len(), 1);
        let (_, work) =
            visible_resource(&state, token, &team.id, owner.session, machine, "work").await;
        assert_eq!(work[0]["status"], "completed");
        let accepted = &results[0];
        assert_eq!(accepted["objectiveId"], id);
        assert_eq!(accepted["conclusion"], conclusion);
        assert_eq!(accepted["revision"], 1);
        assert!(accepted["acceptedAt"].as_i64().unwrap() > 0);
        assert_eq!(accepted["evidence"].as_array().unwrap().len(), 2);
        assert_eq!(accepted["evidence"][1]["role"], "verify");
        assert_eq!(
            accepted["evidence"][1]["reportId"],
            verify["arguments"]["requestId"]
        );
        let replay = owner.objective(&id, "accept", accept).await;
        assert_eq!(replay["status"], "accepted");
        assert_eq!(replay["newConclusion"], false);
        assert_eq!(replay["conclusion"], accepted["conclusion"]);
        assert_eq!(
            visible_conclusions(&state, token, &team.id, owner.session, machine).await,
            (200, results)
        );
        assert_eq!(rev_journal.lock().unwrap().inputs.len(), index + 1);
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
            let size = imp_journal.lock().unwrap().inputs.len();
            let stopped = owner
                .objective(&id, "stop", json!({"expectedRevision":ready["revision"]}))
                .await;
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
            assert_eq!(imp_journal.lock().unwrap().inputs.len(), size);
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
                    wait["answer"].as_str().unwrap().contains(CHECKOUT),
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
        let mut unreadable = Value::Null;
        for (index, worker) in [
            (&coder, implementation),
            (&reviewer, review),
            (&coder, implementation),
        ]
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
            } else if index == 2 {
                unreadable = cmd["arguments"]["requestId"].clone();
                input["history"] = json!({"afterSeq":"1","throughSeq":"101"});
                input["turnId"] = json!("missing-journal");
                input["result"] = json!("Only the report ending is available.");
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
        let known = owner
            .call(
                "deskfleet_team_objective",
                Op::TeamObjective,
                None,
                json!({"action":"report","query":"alternative implementation"}),
            )
            .await
            .unwrap();
        assert_eq!(known["worker"]["machineId"], review.machine_id);
        assert_eq!(known["text"], "2. Choose the alternative implementation.");
        let missing = owner
            .call(
                "deskfleet_team_objective",
                Op::TeamObjective,
                None,
                json!({"action":"report","reportId":unreadable}),
            )
            .await
            .unwrap_err();
        assert!(
            missing.contains("original worker journal is unavailable"),
            "{missing}"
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
    // Match the archived/readable conversation scope, including a second
    // registration of the same physical Machine in a different Team.
    let token = raw["token"].as_str().unwrap();
    work::check_direct_assignment(&cloud, &reviewer, token).await;
    let other = store.create_team(&user.id, "Other team").await.unwrap();
    sdk.override_gate(rollout::GATE, true, Some(&other.id));
    let (same_machine, _) = store
        .enroll(
            &user.id,
            &other.id,
            "coordinator",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &coordinator_identity,
        )
        .await
        .unwrap();
    assert_eq!(same_machine.machine_id, byoa.machine_id);
    assert_ne!(same_machine.id, byoa.id);
    store
        .register_super_agent_machine_session(
            &user.id,
            &other.id,
            &serde_json::from_value(
                json!({"machineId":same_machine.machine_id,"sessionId":"903","providerId":"codex"}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        visible_conclusions(
            &state,
            token,
            &other.id,
            "903",
            Some(&same_machine.machine_id)
        )
        .await,
        (200, json!([]))
    );
    assert_eq!(
        visible_conclusions(&state, token, &other.id, "cloud", None)
            .await
            .0,
        404
    );
    let member = store
        .verified_user("reader@fixture.test", "Member")
        .await
        .unwrap();
    let invite = store
        .invite(&user.id, &team.id, "reader@fixture.test", "member")
        .await
        .unwrap();
    store
        .accept_invite(&member.id, invite["token"].as_str().unwrap())
        .await
        .unwrap();
    let member_login = store.new_session(&member.id).await.unwrap();
    let reader = Conversation {
        user: &member.id,
        login: member_login["sessionId"].as_str().unwrap(),
        ..cloud
    };
    work::check_task_control(&cloud, &reader, &review.machine_id, &rev_journal).await;
    for owner in [&cloud, &own] {
        assert_eq!(
            visible_resource(
                &state,
                member_login["token"].as_str().unwrap(),
                &team.id,
                owner.session,
                owner.machine.map(|(machine, _)| machine),
                "work"
            )
            .await,
            (200, json!([]))
        );
        assert_eq!(
            visible_conclusions(
                &state,
                member_login["token"].as_str().unwrap(),
                &team.id,
                owner.session,
                owner.machine.map(|(machine, _)| machine)
            )
            .await,
            (200, json!([]))
        );
    }
    store
        .lock_cloud_session(&team.id, "cloud")
        .await
        .unwrap()
        .set_archived(true)
        .await
        .unwrap();
    assert_eq!(
        visible_conclusions(&state, token, &team.id, "cloud", None)
            .await
            .1
            .as_array()
            .unwrap()
            .len(),
        1
    );
    store
        .sync_history(
            &byoa.id,
            "903",
            json!({"session":{"id":"903","lastEventSeq":"0","archiveState":"archived"}}),
            vec![],
            vec![],
        )
        .await
        .unwrap();
    assert!(
        store
            .super_agent_sessions(&team.id)
            .await
            .unwrap()
            .iter()
            .any(|session| session.session_id == "903"
                && session.machine_id.as_ref() == Some(&byoa.machine_id)
                && session.archived)
    );
    assert_eq!(
        visible_conclusions(&state, token, &team.id, "903", Some(&byoa.machine_id))
            .await
            .1
            .as_array()
            .unwrap()
            .len(),
        1
    );
    store.revoke_machine(&user.id, &review.id).await.unwrap();
    let (status, work) = visible_resource(&state, token, &team.id, "cloud", None, "work").await;
    assert_eq!(status, 200);
    let direct = work
        .as_array()
        .unwrap()
        .iter()
        .find(|task| task["title"] == "Check release notes")
        .unwrap();
    assert!(direct["workers"][0].get("sessionId").is_none());
    assert!(direct["workers"][0].get("machineId").is_none());
    let (status, remaining) =
        visible_conclusions(&state, token, &team.id, "903", Some(&byoa.machine_id)).await;
    assert_eq!(status, 200);
    assert!(remaining[0]["conclusion"].is_string());
    assert_eq!(remaining[0]["evidence"].as_array().unwrap().len(), 1);
    assert_eq!(remaining[0]["evidence"][0]["assignment"], "fix");
    store
        .save_catalog(&byoa.id, "1", json!({"sessionIds":[]}), json!([]))
        .await
        .unwrap();
    assert_eq!(
        visible_conclusions(&state, token, &team.id, "903", Some(&byoa.machine_id))
            .await
            .0,
        404
    );
    for task in [imp_task, rev_task, owner_task] {
        task.abort();
    }
    store.close().await.unwrap();
    stop.stop(true).await;
    db.close().await;
}
