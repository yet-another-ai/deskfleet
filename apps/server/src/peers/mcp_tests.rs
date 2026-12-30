//! A machine credential can signal only its own Session's delegated peers.
use super::*;
use crate::hub::outbox::Outbound;
use deskfleet_protocol::control::{RemoteMcpOperation, RemoteMcpRequest};

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn source_attribution_does_not_transfer_ownership_of_an_agent_peer() {
    let mut fixture = Fixture::new().await;
    let original = fixture.peer().await;
    let mut grant = fixture
        .a
        .store
        .peer(&original, &fixture.login)
        .await
        .unwrap();
    let (source, _) = fixture
        .a
        .store
        .enroll(
            &grant.actor.user_id,
            &fixture.team,
            "Source",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &deskfleet_control_store::secret(),
        )
        .await
        .unwrap();
    grant.peer_id = uuid::Uuid::new_v4().to_string();
    grant.actor.source_machine =
        Some(json!({"id": source.machine_id, "originId": source.origin_id}));
    fixture
        .a
        .store
        .save_peer(&grant, &fixture.login, now_ms() + 60_000)
        .await
        .unwrap();

    daemon_event(
        &fixture.b,
        &fixture.registration,
        "daemon-b",
        grant.peer_id.clone(),
        json!({"kind":"stateChanged", "state":"connected"}),
    )
    .await
    .unwrap();
    let message = tokio::time::timeout(Duration::from_secs(5), fixture.events.recv())
        .await
        .unwrap();
    assert!(
        matches!(message, Some(ControlMessage::PeerEvent { peer_id, .. }) if peer_id == grant.peer_id)
    );
    assert!(
        fixture
            .a
            .store
            .valid_machine_peers(&source.id)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        fixture
            .a
            .store
            .revoke_machine_peers(&source)
            .await
            .unwrap()
            .is_empty()
    );
    peers::close(
        request(&fixture.token),
        fixture.a.clone(),
        grant.peer_id.into(),
    )
    .await
    .unwrap();
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn full_source_outbox_reconciles_only_the_registrations_own_ports() {
    let fixture = Fixture::new().await;
    let store = &fixture.a.store;
    let original = fixture.peer().await;
    let mut grant = store.peer(&original, &fixture.login).await.unwrap();
    let identity = deskfleet_control_store::secret();
    let other_team = store
        .create_team(&grant.actor.user_id, "Other")
        .await
        .unwrap();
    let enroll = async |team: &str| {
        let (source, _) = store
            .enroll(
                &grant.actor.user_id,
                team,
                "Source",
                &uuid::Uuid::new_v4().to_string(),
                "1",
                json!({}),
                &identity,
            )
            .await
            .unwrap();
        source
    };
    let source = enroll(&fixture.team).await;
    let other = enroll(&other_team.id).await;
    assert_eq!(source.machine_id, other.machine_id);
    grant.purpose = "ports".into();
    grant.actions = vec!["ports:forward".into()];
    // The second row matches the requested Team but has the other catalog's
    // origin. It belongs to neither source registration.
    for (id, origin) in [
        ("active", &source.origin_id),
        ("wrong-origin", &other.origin_id),
    ] {
        grant.peer_id = id.into();
        grant.actor.source_machine =
            Some(json!({"id": source.machine_id, "originId": origin, "sessionId": "one"}));
        store
            .save_peer(&grant, &fixture.login, now_ms() + 60_000)
            .await
            .unwrap();
    }
    assert!(
        store
            .valid_machine_peers(&other.id)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(store.revoke_machine_peers(&other).await.unwrap().is_empty());

    let hub = &fixture.a.hub;
    let (send, mut messages) = mpsc::channel(1);
    let (shutdown, _shutdown) = watch::channel(None);
    hub.add_daemon(
        &source.id,
        &source.team_id,
        &source.machine_id,
        "source",
        send.clone(),
        shutdown,
    )
    .await
    .unwrap();
    hub.reconcile_daemon(&source.id, "source").await.unwrap();
    assert!(
        matches!(messages.try_recv(), Ok(ControlMessage::ReconcilePeers { peers })
        if peers.len() == 1 && peers[0].peer_id == "active")
    );

    send.try_send(ControlMessage::Ping).unwrap();
    let revoked = store.revoke_machine_peers(&source).await.unwrap();
    assert_eq!(revoked.len(), 1);
    assert_eq!(revoked[0].peer_id, "active");
    hub.revoke(revoked, "logout").await.unwrap();
    assert!(matches!(
        messages.try_recv_outbound(),
        Ok(Outbound::Reconcile)
    ));
    hub.reconcile_daemon(&source.id, "source").await.unwrap();
    assert!(matches!(messages.try_recv(), Ok(ControlMessage::Ping)));
    assert!(
        matches!(messages.try_recv(), Ok(ControlMessage::ReconcilePeers { peers }) if peers.is_empty())
    );
    assert!(store.peer("wrong-origin", &fixture.login).await.is_ok());
    assert!(store.peer(&original, &fixture.login).await.is_ok());
    hub.remove_daemon(&source.id, "source").await;
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_mcp_ports_bind_the_session_and_signal_between_registrations() {
    let mut fixture = Fixture::new().await;
    let login = fixture.a.store.authenticate(&fixture.token).await.unwrap();
    let (source, token) = fixture
        .a
        .store
        .enroll(
            &login.user.id,
            &fixture.team,
            "Source daemon",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &deskfleet_control_store::secret(),
        )
        .await
        .unwrap();
    let (send, mut source_events) = mpsc::channel(16);
    let (shutdown, _shutdown) = watch::channel(None);
    fixture
        .a
        .hub
        .add_daemon(
            &source.id,
            &source.team_id,
            &source.machine_id,
            "daemon-a",
            send,
            shutdown,
        )
        .await
        .unwrap();

    let state = fixture.a.clone();
    let machine = fixture.machine.clone();
    let call = |session: &str, arguments: Value| {
        let body = RemoteMcpRequest {
            user_id: login.user.id.clone(),
            device_id: login.device_id.clone(),
            session_id: session.into(),
            operation: RemoteMcpOperation::PortForward,
            machine_id: Some(machine.clone()),
            arguments,
        };
        let state = state.clone();
        let req = request(&token);
        actix_web::rt::spawn(
            async move { crate::remote_mcp::call(req, state, web::Json(body)).await },
        )
    };

    let invalid = call("one", json!({"action":"create","purpose":"desktop"}))
        .await
        .unwrap();
    assert_eq!(invalid.unwrap_err().status, StatusCode::BAD_REQUEST);
    let denied = call("one", json!({"action":"create"}));
    let (id, params) = fixture.next_request("remoteMcp").await;
    assert_eq!(
        params,
        json!({
            "source":{"teamId":fixture.team,"machineId":source.machine_id,"sessionId":"one"},
            "operation":"portForward", "arguments":{}
        })
    );
    fixture.response(&id, json!({"allowed":false})).await;
    assert_eq!(
        denied.await.unwrap().unwrap_err().status,
        StatusCode::FORBIDDEN
    );

    let creating = call("one", json!({"action":"create"}));
    let (id, _) = fixture.next_request("remoteMcp").await;
    fixture.response(&id, json!({"allowed":true})).await;
    let grant = creating.await.unwrap().unwrap();
    let peer_id = grant["peerId"].as_str().unwrap();
    let auth = &grant["authorization"];
    assert_eq!(
        auth["actor"]["sourceMachine"],
        json!({
            "id":source.machine_id, "originId":source.origin_id, "sessionId":"one",
        })
    );
    assert_eq!(auth["purpose"], "ports");
    assert_eq!(auth["actions"], json!(["ports:forward"]));
    let issued = chrono::DateTime::parse_from_rfc3339(auth["issuedAt"].as_str().unwrap()).unwrap();
    let expires =
        chrono::DateTime::parse_from_rfc3339(auth["expiresAt"].as_str().unwrap()).unwrap();
    assert_eq!((expires - issued).num_seconds(), 3600);
    assert!(expires.timestamp_millis() <= login.expires_at);

    // Direction matters, even for the same logged-in user and target.
    let ordinary = fixture.peer().await;
    let check = |peer: &str| json!({"action":"check","peerId":peer});
    assert_eq!(
        call("one", check(peer_id))
            .await
            .unwrap()
            .unwrap()
            .into_inner(),
        json!({"active": true})
    );
    for (session, peer) in [("other", peer_id), ("one", ordinary.as_str())] {
        assert_eq!(
            call(session, check(peer))
                .await
                .unwrap()
                .unwrap_err()
                .status,
            StatusCode::FORBIDDEN
        );
    }
    let close = |peer: &str| json!({"action":"close","peerId":peer});
    assert_eq!(
        call("one", close(&ordinary))
            .await
            .unwrap()
            .unwrap_err()
            .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call("other", close(peer_id))
            .await
            .unwrap()
            .unwrap_err()
            .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        peers::close(
            request(&fixture.token),
            state.clone(),
            peer_id.to_owned().into()
        )
        .await
        .unwrap_err()
        .status,
        StatusCode::FORBIDDEN
    );

    let sdp = peers::tests::sdp();
    let answer = sdp.replace("ice-ufrag:one", "ice-ufrag:two");
    call(
        "one",
        json!({"action":"candidate","peerId":peer_id,"candidate":candidate_value(10001)}),
    )
    .await
    .unwrap()
    .unwrap();
    let offering = call("one", json!({"action":"offer","peerId":peer_id,"sdp":sdp}));
    let (id, offer) = fixture.next_request("peer.offer").await;
    assert_eq!(&offer["authorization"], auth);
    assert_eq!(offer["iceServers"], grant["iceServers"]);
    fixture.response(&id, json!({"sdp":answer})).await;
    let (id, ice) = fixture.next_request("peer.candidate").await;
    assert_eq!(ice["candidate"]["usernameFragment"], "one");
    fixture.response(&id, json!({})).await;
    assert_eq!(offering.await.unwrap().unwrap()["sdp"], answer);

    let event = json!({"kind":"iceCandidate","candidate":candidate_value(10002)});
    let deliver = daemon_event(
        &fixture.b,
        &fixture.registration,
        "daemon-b",
        peer_id.into(),
        event,
    );
    let acknowledge = async {
        let Some(ControlMessage::Request {
            id, method, params, ..
        }) = source_events.recv().await
        else {
            panic!("missing source signaling request")
        };
        assert_eq!(method, "peer.mcpEvent");
        assert_eq!(params["peerId"], peer_id);
        assert_eq!(params["event"]["candidate"]["usernameFragment"], "two");
        state
            .hub
            .response(&source.id, "daemon-a", &id, Ok(json!({})))
            .await;
    };
    let (delivered, ()) = tokio::time::timeout(Duration::from_secs(6), async {
        tokio::join!(deliver, acknowledge)
    })
    .await
    .unwrap();
    delivered.unwrap();
    assert!(fixture.events.try_recv().is_err());

    call("one", close(peer_id)).await.unwrap().unwrap();
    assert_eq!(
        call("one", check(peer_id))
            .await
            .unwrap()
            .unwrap_err()
            .status,
        StatusCode::NOT_FOUND
    );
    for queue in [&mut fixture.requests, &mut source_events] {
        let revoked = tokio::time::timeout(Duration::from_secs(5), queue.recv())
            .await
            .unwrap();
        assert!(
            matches!(revoked, Some(ControlMessage::PeerRevoked{ peer_id: id, .. }) if id==peer_id)
        );
    }
    assert!(
        fixture.events.try_recv().is_err(),
        "delegated revocation belongs to the two daemons"
    );
    assert!(fixture.a.store.peer(peer_id, &fixture.login).await.is_err());
    assert!(
        fixture
            .a
            .store
            .peer(&ordinary, &fixture.login)
            .await
            .is_ok()
    );

    // Removing the source also revokes its outgoing peers, without affecting
    // peers opened directly by a client on the same target.
    let creating = call("one", json!({"action":"create"}));
    let (id, _) = fixture.next_request("remoteMcp").await;
    fixture.response(&id, json!({"allowed":true})).await;
    let other = creating.await.unwrap().unwrap();
    fixture
        .a
        .store
        .revoke_machine(&login.user.id, &source.id)
        .await
        .unwrap();
    let revoked = fixture.a.store.revoke_machine_peers(&source).await.unwrap();
    assert_eq!(revoked.len(), 1);
    assert_eq!(revoked[0].peer_id, other["peerId"]);
    fixture.a.hub.remove_daemon(&source.id, "daemon-a").await;
    drop(state);
    fixture.close().await;
}

#[actix_web::test]
#[ignore = "requires a real PostgreSQL TEST_DATABASE_URL"]
async fn postgres_mcp_files_bind_the_session_and_grant_read_or_write_actions() {
    let mut fixture = Fixture::new().await;
    let login = fixture.a.store.authenticate(&fixture.token).await.unwrap();
    let (source, token) = fixture
        .a
        .store
        .enroll(
            &login.user.id,
            &fixture.team,
            "Source daemon",
            &uuid::Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &deskfleet_control_store::secret(),
        )
        .await
        .unwrap();
    let (send, _source_events) = mpsc::channel(16);
    let (shutdown, _shutdown) = watch::channel(None);
    fixture
        .a
        .hub
        .add_daemon(
            &source.id,
            &source.team_id,
            &source.machine_id,
            "daemon-a",
            send,
            shutdown,
        )
        .await
        .unwrap();

    let state = fixture.a.clone();
    let machine = fixture.machine.clone();
    let call = |session: &str, arguments: Value| {
        let body = RemoteMcpRequest {
            user_id: login.user.id.clone(),
            device_id: login.device_id.clone(),
            session_id: session.into(),
            operation: RemoteMcpOperation::FilePeer,
            machine_id: Some(machine.clone()),
            arguments,
        };
        let state = state.clone();
        let req = request(&token);
        actix_web::rt::spawn(
            async move { crate::remote_mcp::call(req, state, web::Json(body)).await },
        )
    };

    let invalid = call("one", json!({"action":"create","access":"admin"}))
        .await
        .unwrap();
    assert_eq!(invalid.unwrap_err().status, StatusCode::BAD_REQUEST);

    let denied = call("one", json!({"action":"create","access":"read"}));
    let (id, params) = fixture.next_request("remoteMcp").await;
    assert_eq!(
        params,
        json!({
            "source":{"teamId":fixture.team,"machineId":source.machine_id,"sessionId":"one"},
            "operation":"filePeer", "arguments":{"access":"read"}
        })
    );
    fixture
        .response(
            &id,
            json!({"allowed":false,"allowRead":false,"allowOperate":false}),
        )
        .await;
    assert_eq!(
        denied.await.unwrap().unwrap_err().status,
        StatusCode::FORBIDDEN
    );

    let creating = call("one", json!({"action":"create","access":"read"}));
    let (id, _) = fixture.next_request("remoteMcp").await;
    fixture
        .response(
            &id,
            json!({"allowed":true,"allowRead":true,"allowOperate":false}),
        )
        .await;
    let grant = creating.await.unwrap().unwrap();
    let peer_id = grant["peerId"].as_str().unwrap();
    let auth = &grant["authorization"];
    assert_eq!(auth["purpose"], "files");
    assert_eq!(auth["actions"], json!(["files:read"]));
    assert_eq!(
        auth["actor"]["sourceMachine"],
        json!({
            "id":source.machine_id, "originId":source.origin_id, "sessionId":"one",
        })
    );

    let write_denied = call("one", json!({"action":"create","access":"write"}));
    let (id, _) = fixture.next_request("remoteMcp").await;
    fixture
        .response(
            &id,
            json!({"allowed":true,"allowRead":true,"allowOperate":false}),
        )
        .await;
    assert_eq!(
        write_denied.await.unwrap().unwrap_err().status,
        StatusCode::FORBIDDEN
    );

    let writing = call("one", json!({"action":"create","access":"write"}));
    let (id, _) = fixture.next_request("remoteMcp").await;
    fixture
        .response(
            &id,
            json!({"allowed":true,"allowRead":true,"allowOperate":true}),
        )
        .await;
    let write_grant = writing.await.unwrap().unwrap();
    assert_eq!(
        write_grant["authorization"]["actions"],
        json!(["files:read", "files:write"])
    );

    let check = |peer: &str| json!({"action":"check","peerId":peer});
    assert_eq!(
        call("one", check(peer_id))
            .await
            .unwrap()
            .unwrap()
            .into_inner(),
        json!({"active": true})
    );
    assert_eq!(
        call("other", check(peer_id))
            .await
            .unwrap()
            .unwrap_err()
            .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        peers::close(
            request(&fixture.token),
            state.clone(),
            peer_id.to_owned().into()
        )
        .await
        .unwrap_err()
        .status,
        StatusCode::FORBIDDEN
    );

    call("one", json!({"action":"close","peerId":peer_id}))
        .await
        .unwrap()
        .unwrap();
    call(
        "one",
        json!({"action":"close","peerId":write_grant["peerId"].as_str().unwrap()}),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.a.hub.remove_daemon(&source.id, "daemon-a").await;
    drop(state);
    fixture.close().await;
}
