use super::*;

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn notes_follow_the_current_human_between_conversations_in_one_membership() {
    let (database, state, sdk) = fixture_state("127.0.0.1:3100".parse().unwrap()).await;
    let store = state.store.clone();
    let owner = store
        .verified_user("owner@fixture.test", "Owner")
        .await
        .unwrap();
    let member = store
        .verified_user("member@fixture.test", "Member")
        .await
        .unwrap();
    let team = store.create_team(&owner.id, "One").await.unwrap();
    let other = store.create_team(&owner.id, "Two").await.unwrap();
    let invite = store
        .invite(&owner.id, &team.id, "member@fixture.test", "member")
        .await
        .unwrap();
    store
        .accept_invite(&member.id, invite["token"].as_str().unwrap())
        .await
        .unwrap();
    let login = store.new_session(&owner.id).await.unwrap();
    let member_login = store.new_session(&member.id).await.unwrap();
    for (team_id, session) in [
        (&team.id, "wrun_a"),
        (&team.id, "wrun_b"),
        (&other.id, "wrun_c"),
    ] {
        sdk.override_gate(rollout::GATE, true, Some(team_id));
        store.bind_cloud_session(team_id, session).await.unwrap();
    }
    let app = test::init_service(
        App::new()
            .app_data(web::Data::new(state))
            .configure(crate::configure),
    )
    .await;
    let principal = |user: &str, login: &Value, team: &str, session: &str| {
        json!({
            "authenticator": "deskfleet", "principalType": "user", "principalId": user,
            "attributes": { "loginId": login["sessionId"], "teamId": team, "sessionId": session, "userRequestHash": "human-delivery" }
        })
    };
    let first = principal(&owner.id, &login, &team.id, "wrun_a");
    let second = principal(&owner.id, &login, &team.id, "wrun_b");
    let other_team = principal(&owner.id, &login, &other.id, "wrun_c");
    let other_member = principal(&member.id, &member_login, &team.id, "wrun_a");
    let wrong_team = principal(&owner.id, &login, &other.id, "wrun_a");
    let mut worker = first.clone();
    worker["attributes"]["userRequestHash"] = Value::Null;
    let call = |current: &Value, body: &Value| {
        let forwarded = json!({"initiator": first, "current": current});
        test::TestRequest::post()
            .uri("/api/super-agent/memory")
            .insert_header(("Authorization", "Bearer fixture-secret"))
            .insert_header((
                "eve-forwarded-principal",
                URL_SAFE_NO_PAD.encode(forwarded.to_string()),
            ))
            .set_json(body)
            .to_request()
    };
    let list = json!({"action":"list"});
    let save = json!({"action":"remember", "operationId":"call-1", "key":"lang", "fact":"EN"});
    let edit = json!({"action":"remember", "operationId":"call-2", "key":"lang", "fact":"中文"});
    let remove = json!({"action":"forget", "operationId":"call-3", "key":"lang"});
    for (request, expected) in [
        (call(&worker, &list), StatusCode::FORBIDDEN),
        (call(&worker, &save), StatusCode::FORBIDDEN),
        (call(&wrong_team, &list), StatusCode::NOT_FOUND),
        (
            call(
                &first,
                &json!({"action":"forget", "operationId":"call-1", "key":"lang", "userId":member.id}),
            ),
            StatusCode::BAD_REQUEST,
        ),
    ] {
        assert_eq!(test::call_service(&app, request).await.status(), expected);
    }
    let response = test::call_service(&app, call(&first, &save)).await;
    assert_eq!(response.status(), StatusCode::OK);
    for current in [&other_team, &other_member] {
        let reply: Value = test::call_and_read_body_json(&app, call(current, &list)).await;
        assert_eq!(reply, json!({"notes":[]}));
    }
    let reply: Value = test::call_and_read_body_json(&app, call(&second, &list)).await;
    assert_eq!(reply["notes"][0]["fact"], "EN");
    for request in [call(&second, &edit), call(&first, &save)] {
        assert_eq!(
            test::call_service(&app, request).await.status(),
            StatusCode::OK
        );
    }
    let reply: Value = test::call_and_read_body_json(&app, call(&first, &list)).await;
    assert_eq!(reply["notes"].as_array().unwrap().len(), 1);
    assert_eq!(reply["notes"][0]["fact"], "中文");
    for request in [call(&first, &remove), call(&second, &edit)] {
        assert_eq!(
            test::call_service(&app, request).await.status(),
            StatusCode::OK
        );
    }
    let reply: Value = test::call_and_read_body_json(&app, call(&second, &list)).await;
    assert_eq!(reply, json!({"notes":[]}));
    assert_eq!(
        test::call_service(&app, call(&other_member, &save))
            .await
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        store
            .cloud_agent_notes(&team.id, &member.id)
            .await
            .unwrap()
            .len(),
        1
    );
    store
        .change_member(&owner.id, &team.id, &member.id, None)
        .await
        .unwrap();
    assert!(
        store
            .cloud_agent_notes(&team.id, &member.id)
            .await
            .unwrap()
            .is_empty()
    );
    drop(app);
    store.close().await.unwrap();
    database.close().await;
}
