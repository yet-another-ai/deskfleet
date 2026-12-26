use super::*;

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
    let stopped = cloud
        .objective(&id, "stop", json!({"assignmentKey":"one"}))
        .await;
    assert_eq!(
        stopped["assignments"][0]["attempts"][0]["stopStatus"],
        "unconfirmed"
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
}
