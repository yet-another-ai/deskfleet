use super::*;
use actix_web::http::StatusCode;
use uuid::Uuid;

pub(super) const LOST_DISPATCH: &str = "Start the build and lose the first receipt";
pub(super) const MISMATCHED_SESSION: &str = "Lose one stop receipt after a journal mismatch";
const CONTROL: &str = "deskfleet/work/control";

enum Origin {
    Human,
    Worker,
    WorkerWithStaleProof,
}

async fn rpc(
    cloud: &Conversation<'_>,
    method: &str,
    params: &Value,
    origin: Origin,
) -> (StatusCode, Value) {
    let mut principal = json!({
        "authenticator":"deskfleet","principalType":"user","principalId":cloud.user,
        "attributes":{"loginId":cloud.login,"teamId":cloud.team,"sessionId":cloud.session}
    });
    if !matches!(origin, Origin::Worker) {
        principal["attributes"]["userRequestHash"] = json!(human_request_hash("Manage my task"));
    }
    if !matches!(origin, Origin::Human) {
        principal["issuer"] = json!("deskfleet-worker");
    }
    let app = test::init_service(
        App::new()
            .app_data(cloud.state.clone())
            .configure(crate::configure),
    )
    .await;
    let request = test::TestRequest::post()
        .uri("/api/super-agent/mcp")
        .insert_header(("Authorization", "Bearer fixture-secret"))
        .insert_header((
            "eve-forwarded-principal",
            URL_SAFE_NO_PAD.encode(json!({"current":principal}).to_string()),
        ))
        .set_json(json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
        .to_request();
    let response = test::call_service(&app, request).await;
    (response.status(), test::read_body_json(response).await)
}

async fn control(cloud: &Conversation<'_>, params: &Value) -> Value {
    let (status, mut body) = rpc(cloud, CONTROL, params, Origin::Human).await;
    assert_eq!(status, StatusCode::OK, "{params}: {body}");
    body["result"].take()
}

async fn reject(cloud: &Conversation<'_>, params: &Value) {
    let (status, body) = rpc(cloud, CONTROL, params, Origin::Human).await;
    assert!(status.is_client_error(), "{params}: {status} {body}");
}

pub(super) async fn check_task_control(
    cloud: &Conversation<'_>,
    reader: &Conversation<'_>,
    machine: &str,
    journal: &Mutex<WorkerJournal>,
) {
    let count = || journal.lock().unwrap().inputs.len();
    let before = count();
    let request = Uuid::new_v4();
    let original = json!({"arguments":{"requestId":request,"machineId":machine,"provider":"codex",
        "prompt":LOST_DISPATCH,"workspaceId":"1","context":"worktree","baseBranch":"release"}});
    assert!(
        cloud
            .assign(&original)
            .await
            .unwrap_err()
            .contains("dropped")
    );
    assert_eq!(count(), before + 1);

    let recover = json!({"action":"recover","requestId":request});
    let operation = Uuid::new_v4();
    let follow = json!({"action":"continue","requestId":request,"operationId":operation,
        "prompt":MISMATCHED_SESSION});
    let stop = json!({"action":"stop","requestId":request});
    // An active member may read this conversation but cannot operate on
    // another sender's work. Automated deliveries have no human proof.
    for action in [&recover, &follow, &stop] {
        reject(reader, action).await;
        for origin in [Origin::Worker, Origin::WorkerWithStaleProof] {
            assert_eq!(
                rpc(cloud, CONTROL, action, origin).await.0,
                StatusCode::FORBIDDEN
            );
        }
    }
    for raw in ["create", "send", "cancel", "stop"] {
        let tool = json!({"name":format!("deskfleet_remote_session_{raw}"),
            "arguments":{"machineId":machine,"requestId":Uuid::new_v4(),"sessionId":"worker",
                         "provider":"codex","prompt":"Injected follow-up"}});
        assert_eq!(
            rpc(cloud, "tools/call", &tool, Origin::Worker).await.0,
            StatusCode::FORBIDDEN
        );
    }
    // Never trust model-supplied routing or replacement instructions for a replay.
    for (key, value) in [
        ("sessionId", "other"),
        ("machineId", machine),
        ("prompt", "modified"),
    ] {
        let mut forged = recover.clone();
        forged[key] = json!(value);
        reject(cloud, &forged).await;
    }
    reject(
        cloud,
        &json!({"action":"recover","requestId":Uuid::new_v4()}),
    )
    .await;
    assert_eq!(count(), before + 1);

    let receipt = control(cloud, &recover).await;
    assert_eq!(
        receipt,
        json!({"status":"submitted","requestId":request,"machineId":machine,
        "sessionId":"worker","inputId":"101"})
    );
    assert_eq!(control(cloud, &recover).await, receipt);
    assert_eq!(count(), before + 1);
    let mut duplicate = follow.clone();
    duplicate["operationId"] = json!(request);
    reject(cloud, &duplicate).await;
    let submitted = control(cloud, &follow).await;
    assert_eq!(
        submitted,
        json!({"status":"submitted","requestId":operation,"machineId":machine,
        "sessionId":"worker","inputId":"103"})
    );
    assert_eq!(control(cloud, &follow).await, submitted);
    assert_eq!(
        control(cloud, &json!({"action":"recover","requestId":operation})).await,
        submitted
    );
    let mut changed = follow.clone();
    changed["prompt"] = json!("Change the scope under the old ID");
    reject(cloud, &changed).await;
    let mut redirected = follow.clone();
    redirected["requestId"] = json!(Uuid::new_v4());
    assert_eq!(
        rpc(cloud, CONTROL, &redirected, Origin::Human).await.0,
        StatusCode::CONFLICT
    );
    // A worker returning a different Session for a known send must not
    // redirect the next instruction, even when its status is otherwise live.
    reject(
        cloud,
        &json!({"action":"continue","requestId":operation,
        "operationId":Uuid::new_v4(),"prompt":"Do not redirect this instruction"}),
    )
    .await;
    assert_eq!(count(), before + 2);
    let sent = journal.lock().unwrap().inputs[&operation.to_string()].clone();
    assert_eq!(sent["sessionId"], "worker");
    assert_eq!(sent["prompt"], follow["prompt"]);

    // Replay belongs to the follow-up even if the parent has been replaced.
    // A new operation against that same parent must remain blocked.
    let mut replacement = original;
    replacement["arguments"]["supersedesRequestId"] = json!(request);
    let prior = Uuid::new_v4();
    replacement["arguments"]["requestId"] = json!(prior);
    replacement["arguments"]["prompt"] = json!("Replace build");
    cloud.assign(&replacement).await.unwrap();
    reject(cloud, &recover).await;
    assert_eq!(control(cloud, &follow).await, submitted);
    let mut fresh = follow.clone();
    fresh["operationId"] = json!(Uuid::new_v4());
    reject(cloud, &fresh).await;

    let stop = json!({"action":"stop","requestId":operation});
    let stops = journal.lock().unwrap().stops;
    // A missing response needs a second stop. Once confirmed, a replay must
    // use the persisted acknowledgement even if the worker is still online.
    for (status, dispatches) in [("stopping", 1), ("stopped", 2), ("stopped", 2)] {
        assert_eq!(
            control(cloud, &stop).await,
            json!({"requestId":operation,"status":status})
        );
        assert_eq!(journal.lock().unwrap().stops, stops + dispatches);
        reject(cloud, &json!({"action":"recover","requestId":operation})).await;
    }
    reject(cloud, &follow).await;
    check_stop_during_status(cloud, journal, prior).await;
    assert_eq!(count(), before + 3);
}

async fn check_stop_during_status(
    cloud: &Conversation<'_>,
    journal: &Mutex<WorkerJournal>,
    prior: Uuid,
) {
    // Hold just this probe so the stop can commit between the initial
    // assignment lookup and the follow-up bind, without relying on sleeps.
    let (hold, probe) = tokio::sync::oneshot::channel();
    journal.lock().unwrap().hold_status = Some(hold);
    let follow = json!({"action":"continue","requestId":prior,
        "operationId":Uuid::new_v4(),"prompt":"Never dispatch after the stop"});
    let pending = rpc(cloud, CONTROL, &follow, Origin::Human);
    tokio::pin!(pending);
    let (registration, id, requests) = tokio::select! {
        result = &mut pending => panic!("follow-up skipped the status probe: {result:?}"),
        held = probe => held.unwrap(),
    };
    assert_eq!(requests, json!([prior]));
    assert_eq!(
        control(cloud, &json!({"action":"stop","requestId":prior})).await,
        json!({"requestId":prior,"status":"stopped"})
    );
    let stale = json!([{"requestId":prior,"sessionId":"worker","status":"working"}]);
    cloud
        .state
        .hub
        .response(&registration, "objective", &id, Ok(stale))
        .await;
    let (status, body) = pending.await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    // The failed bind must roll back. Its operation ID cannot become a new
    // recoverable assignment once the parent has been stopped.
    let recover = json!({"action":"recover","requestId":follow["operationId"]});
    let (status, body) = rpc(cloud, CONTROL, &recover, Origin::Human).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
}

pub(super) async fn check_direct_assignment(
    cloud: &Conversation<'_>,
    worker: &Conversation<'_>,
    token: &str,
) {
    let request = uuid::Uuid::new_v4();
    let (machine, _) = worker.machine.unwrap();
    let command = json!({"arguments":{"requestId":request,"machineId":machine,"provider":"codex",
        "title":"Check release notes","prompt":"Private task description","workspaceId":"1"}});
    cloud.assign(&command).await.unwrap();
    let read = || visible_resource(cloud.state, token, cloud.team, cloud.session, None, "work");
    let (status, work) = read().await;
    assert_eq!(status, 200);
    let standalone = |rows: &Value| {
        rows.as_array()
            .unwrap()
            .iter()
            .find(|row| row["workers"][0]["requestId"] == request.to_string())
            .unwrap()
            .clone()
    };
    let task = standalone(&work);
    assert_eq!(task["title"], "Check release notes");
    assert_eq!(task["status"], "needs_you");
    reject(
        cloud,
        &json!({"action":"continue","requestId":request,
        "operationId":Uuid::new_v4(),"prompt":"Do not bypass the pending permission"}),
    )
    .await;
    assert!(task.get("objectiveId").is_none());
    assert!(!work.to_string().contains("Private task description"));

    let app = test::init_service(
        App::new()
            .app_data(cloud.state.clone())
            .configure(crate::configure),
    )
    .await;
    let rpc = || {
        test::TestRequest::post()
            .uri("/api/super-agent/mcp")
            .insert_header(("Authorization", "Bearer fixture-secret"))
            .set_json(json!({"jsonrpc":"2.0","id":1,"method":"deskfleet/work",
            "params":{"teamId":"other","sessionId":"other"}}))
    };
    assert_eq!(
        test::call_service(&app, rpc().to_request()).await.status(),
        401
    );
    let principal = json!({"current":{"authenticator":"deskfleet","issuer":"deskfleet-worker",
        "principalType":"user","principalId":cloud.user,
        "attributes":{"loginId":cloud.login,"teamId":cloud.team,"sessionId":cloud.session}}});
    let request_rpc = rpc().insert_header((
        "eve-forwarded-principal",
        URL_SAFE_NO_PAD.encode(principal.to_string()),
    ));
    let response: Value = test::call_and_read_body_json(&app, request_rpc.to_request()).await;
    assert_eq!(standalone(&response["result"]["work"]), task);

    worker
        .call(
            "",
            Op::SessionResult,
            None,
            json!({
                "owner":{"teamId":cloud.team,"sessionId":cloud.session,"kind":"superAgent"},
                "requestId":request,"turnId":"2","inputId":"101",
                "turnState":"unverified","result":"Do not confuse this with acceptance"
            }),
        )
        .await
        .unwrap();
    let (_, work) = read().await;
    assert_eq!(standalone(&work)["status"], "unverified");
    assert!(!work.to_string().contains("Do not confuse"));
    assert_eq!(
        control(cloud, &json!({"action":"recover","requestId":request})).await,
        json!({"status":"unconfirmed","requestId":request})
    );

    let reported = uuid::Uuid::new_v4();
    let mut next = command.clone();
    next["arguments"]["requestId"] = json!(reported);
    next["arguments"]["title"] = json!("Fix failing tests");
    cloud.assign(&next).await.unwrap();
    worker
        .call(
            "",
            Op::SessionResult,
            None,
            json!({
                "owner":{"teamId":cloud.team,"sessionId":cloud.session,"kind":"superAgent"},
                "requestId":reported,"turnId":"2","inputId":"101",
                "turnState":"completed","result":"Tests failed. The bug is still open."
            }),
        )
        .await
        .unwrap();
    let (_, work) = read().await;
    assert!(
        work.as_array()
            .unwrap()
            .iter()
            .any(
                |task| task["workers"][0]["requestId"] == reported.to_string()
                    && task["status"] == "reported"
            )
    );
    assert!(!work.to_string().contains("Tests failed"));
    assert_eq!(
        control(cloud, &json!({"action":"recover","requestId":reported})).await,
        json!({"status":"reported","requestId":reported})
    );

    let stopping = uuid::Uuid::new_v4();
    next["arguments"]["requestId"] = json!(stopping);
    next["arguments"]["title"] = json!("Interrupt build");
    next["arguments"]["prompt"] = json!("Lose one stop receipt");
    cloud.assign(&next).await.unwrap();
    let stop = |resume| {
        test::TestRequest::post()
            .uri(&format!(
                "/api/teams/{}/super-agent/sessions/{}/work/stop",
                cloud.team, cloud.session
            ))
            .insert_header(("Authorization", format!("Bearer {token}")))
            .set_json(json!({"kind":"assignment","requestId":stopping,"resumeOnly":resume}))
            .to_request()
    };
    // Passive refresh must never start a cancellation.
    assert_eq!(test::call_service(&app, stop(true)).await.status(), 409);
    for (resume, expected) in [(false, "stopping"), (true, "stopped"), (true, "stopped")] {
        let response = test::call_service(&app, stop(resume)).await;
        assert_eq!(response.status(), 204, "{response:?}");
        let (_, work) = read().await;
        let task = work
            .as_array()
            .unwrap()
            .iter()
            .find(|task| task["workers"][0]["requestId"] == stopping.to_string())
            .unwrap();
        assert_eq!(task["status"], expected);
    }
    check_partial_stop(cloud, machine, token).await;
}

async fn check_partial_stop(cloud: &Conversation<'_>, machine: &str, token: &str) {
    let id = uuid::Uuid::new_v4().to_string();
    let goal = cloud.objective(&id, "create", json!({
        "userRequest":"Run two checks", "criteria":"Check both packages","sharedConstraints":[],
        "assignments":[
            {"key":"one","scope":"Lose one stop receipt","machineId":machine,"workspaceId":"1","provider":"codex","role":"work","context":"worktree","dependsOn":[],"required":true},
            {"key":"two","scope":"Keep working","machineId":machine,"workspaceId":"1","provider":"codex","role":"work","context":"worktree","dependsOn":[],"required":true}
        ]
    })).await;
    for command in goal["commands"].as_array().unwrap() {
        cloud.dispatch(&id, command).await.unwrap();
    }
    let child = &goal["commands"][0]["arguments"]["requestId"];
    for action in ["recover", "stop"] {
        reject(cloud, &json!({"action":action,"requestId":child})).await;
    }
    for action in ["stop", "retry"] {
        let tool = json!({"name":"deskfleet_team_objective","arguments":{
            "action":action,"objectiveId":id,"expectedRevision":1,"assignmentKey":"one"
        }});
        assert_eq!(
            rpc(cloud, "tools/call", &tool, Origin::Worker).await.0,
            StatusCode::FORBIDDEN
        );
    }
    let missing_revision = json!({"name":"deskfleet_team_objective","arguments":{
        "action":"stop","objectiveId":id,"assignmentKey":"one"
    }});
    let (_, response) = rpc(cloud, "tools/call", &missing_revision, Origin::Human).await;
    assert_eq!(response["result"]["isError"], true, "{response}");
    let stop = json!({"action":"stop","objectiveId":id,"revision":1,"assignmentKey":"one"});
    for (field, value) in [
        ("revision", json!(2)),
        ("assignmentKey", Value::Null),
        ("assignmentKey", json!(" ")),
        ("requestId", child.clone()),
    ] {
        let mut invalid = stop.clone();
        invalid[field] = value;
        reject(cloud, &invalid).await;
    }
    assert_eq!(
        control(cloud, &stop).await,
        json!({
            "objectiveId":id,"revision":1,"assignmentKey":"one","status":"stopping"
        })
    );
    let app = test::init_service(
        App::new()
            .app_data(cloud.state.clone())
            .configure(crate::configure),
    )
    .await;
    for (revision, status) in [(2, 409), (1, 204)] {
        let request = test::TestRequest::post()
            .uri(&format!(
                "/api/teams/{}/super-agent/sessions/{}/work/stop",
                cloud.team, cloud.session
            ))
            .insert_header(("Authorization", format!("Bearer {token}")))
            .set_json(
                json!({"kind":"objective","objectiveId":id,"revision":revision,"resumeOnly":true}),
            )
            .to_request();
        let response = test::call_service(&app, request).await;
        assert_eq!(response.status(), status);
    }
    let (_, work) =
        visible_resource(cloud.state, token, cloud.team, cloud.session, None, "work").await;
    let row = work
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["objectiveId"] == id)
        .unwrap();
    assert_eq!(row["workers"][0]["status"], "stopped");
    assert_eq!(row["workers"][1]["status"], "needs_you");
    assert_eq!(row["status"], "needs_you");
    assert_eq!(
        control(
            cloud,
            &json!({"action":"stop","objectiveId":id,"revision":1})
        )
        .await,
        json!({"objectiveId":id,"revision":1,"status":"stopped"})
    );
}
