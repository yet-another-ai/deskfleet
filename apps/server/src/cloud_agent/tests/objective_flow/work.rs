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
    assert_eq!(standalone(&work)["status"], "blocked");
    assert!(!work.to_string().contains("Do not confuse"));
}
