use super::*;
use outbox::Outbound;
use std::collections::BTreeSet;

#[tokio::test]
async fn route_fence() {
    replay_pg("route_fence", run).await;
}

async fn run(store: &ControlStore, states: &[Value]) {
    let (machine, actor) = registration(store).await;
    let reg = &machine.id;
    let team = store
        .create_team(&actor.user_id, "Other team")
        .await
        .unwrap();
    let (other, _) = store
        .enroll(
            &actor.user_id,
            &team.id,
            "Machine",
            &Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &actor.user_id,
        )
        .await
        .unwrap();
    assert_eq!(other.machine_id, machine.machine_id);
    assert_ne!(other.id, machine.id);
    let hubs = HashMap::from([("n1", node(store, N1).await), ("n2", node(store, N2).await)]);
    let (sibling, _) = store
        .enroll(
            &actor.user_id,
            &machine.team_id,
            "Sibling",
            &Uuid::new_v4().to_string(),
            "1",
            json!({}),
            &Uuid::new_v4().to_string(),
        )
        .await
        .unwrap();
    assert_ne!(sibling.machine_id, machine.machine_id);
    let (sender, mut sibling_socket) = sockets::channel(1);
    hubs["n2"]
        .add_daemon(
            &sibling.id,
            &sibling.team_id,
            &sibling.machine_id,
            "sibling",
            sender,
            watch::channel(None).0,
        )
        .await
        .unwrap();
    let peers = HashMap::from([
        ("p1", Uuid::new_v4().to_string()),
        ("p2", Uuid::new_v4().to_string()),
    ]);
    let mut socket = None;
    let mut viewer = sockets::channel(2);
    let mut previous = None;
    let mut selected = None;
    let mut deadline = now_ms() + 55_000;
    let mut connection = String::new();
    for (index, (before, state)) in states.iter().zip(&states[1..]).enumerate() {
        let target = state["target"].as_str().unwrap();
        let route = &state["route"];
        let holder = route["holder"].as_str().unwrap();
        // The finite model alternates c1 and c2. A third real connection
        // always gets a fresh identity, including after a return to node 1.
        if state["op"] == "replace_as" {
            if before["route"]["holder"] != "" {
                previous = Some((
                    &hubs[before["route"]["holder"].as_str().unwrap()],
                    connection,
                ));
            }
            connection = format!("{target}/{index}");
        }
        let identity = connection.as_str();
        let hub = &hubs[if holder.is_empty() { target } else { holder }];
        let op = state["op"].as_str().unwrap();
        match op {
            "replace_as" => {
                let (tx, rx) = sockets::channel(3);
                hub.add_daemon(
                    reg,
                    &machine.team_id,
                    &machine.machine_id,
                    identity,
                    tx,
                    watch::channel(None).0,
                )
                .await
                .unwrap();
                for receiver in hubs.values() {
                    let id = &receiver.cluster.as_ref().unwrap().id;
                    for message in store.take_node_messages(id, 8).await.unwrap() {
                        receiver
                            .dispatch(serde_json::from_value(message).unwrap())
                            .await
                            .unwrap();
                    }
                }
                socket = Some(rx);
                viewer = sockets::channel(2);
            }
            "late_as" => {
                let (old, stale) = previous.as_ref().unwrap();
                assert!(stale.starts_with(target));
                assert!(!old.is_current(reg, stale).await);
                assert!(
                    old.send_request(reg, stale, ControlMessage::Ping)
                        .await
                        .is_err()
                );
            }
            "cleanup_as" => {
                let (old, stale) = previous.as_ref().unwrap();
                assert!(stale.starts_with(target));
                assert!(!old.remove_daemon(reg, stale).await);
            }
            "foreign_route" => {
                let (tx, _rx) = sockets::channel(1);
                let result = hub
                    .add_daemon(
                        &other.id,
                        &team.id,
                        &other.machine_id,
                        "foreign",
                        tx,
                        watch::channel(None).0,
                    )
                    .await;
                assert_eq!(result.is_ok(), route["authority"] == true);
            }
            "lease_lost_as" => {
                let lost = &hubs[target];
                let cluster = lost.cluster.as_ref().unwrap();
                store.release_node(&cluster.id).await.unwrap();
                cluster.mark_unhealthy();
                lost.fail_local().await;
            }
            "release_failed" => {
                hub.cluster.as_ref().unwrap().mark_unhealthy();
                hub.fail_local().await;
            }
            "renew" => assert!(renew(hub).await.is_err()),
            "link_dead" => {
                // The writer has exited but SQL cleanup has not run yet.
                drop(socket.take().unwrap());
                assert!(hub.is_current(reg, identity).await);
            }
            "presence_notify_failed" => {
                assert!(!store.publish_node("absent", &json!({})).await.unwrap());
            }
            "envelope_failed" => {
                assert!(serde_json::from_value::<Envelope>(json!({"invalid":true})).is_err());
            }
            "grant_as" | "open_replacement_as" => {
                let expires = now_ms() + 3_600_000;
                let auth = grant(
                    &machine,
                    &actor,
                    &peers[target],
                    PeerTransport::Webrtc,
                    expires,
                );
                store
                    .save_peer(&auth, &actor.device_id, expires)
                    .await
                    .unwrap();
            }
            "expire_db_as" => expire(store, &peers[target]).await,
            "revoke_db_as" => {
                store.revoke_peer(&peers[target]).await.unwrap();
            }
            "take_snapshot" | "coalesce_reconcile" => {
                hub.reconcile_daemon(reg, identity).await.unwrap()
            }
            "enqueue_offer_as" => hub
                .send_request(reg, identity, request(&format!("o:{target}")))
                .await
                .unwrap(),
            "deliver" => {
                let message = next_command(socket.as_mut().unwrap()).unwrap();
                check_command(
                    message,
                    before["queue"]["a"].as_str().unwrap(),
                    &before["capture"],
                    &peers,
                );
            }
            "trickle" => viewer
                .0
                .try_send(ControlMessage::PeerEvent {
                    peer_id: "peer".into(),
                    event: json!({"kind":"iceCandidate"}),
                })
                .unwrap(),
            "deliver_answer" => {
                viewer.0.try_send(ControlMessage::Pong).unwrap();
                assert!(matches!(viewer.1.try_recv(), Ok(ControlMessage::Pong)));
            }
            "overflow_as" => {
                // The viewer's full ICE queue drops surplus candidates. The
                // daemon worker's scoped rejection retires just this grant.
                // ingress_tests exercises the worker and notification timing.
                viewer
                    .0
                    .try_send(ControlMessage::PeerEvent {
                        peer_id: peers[target].clone(),
                        event: json!({"kind":"iceCandidate"}),
                    })
                    .unwrap();
                if store.peer_owner(&peers[target], reg).await.is_ok() {
                    let revoked = store.revoke_peer(&peers[target]).await.unwrap();
                    assert_eq!(revoked.len(), 1);
                    assert_eq!(revoked[0].peer_id, peers[target]);
                }
                let remaining = store.valid_machine_peers(reg).await.unwrap();
                for (key, id) in &peers {
                    let expected = &state["peer"][key];
                    assert_eq!(
                        remaining.iter().any(|grant| grant.peer_id == *id),
                        expected["phase"] == "live"
                            && expected["revoked"] == false
                            && expected["expired"] == false
                    );
                }
                assert!(hub.online(reg).await.unwrap());
            }
            "drop_inbox_as" => {
                let id = &hub.cluster.as_ref().unwrap().id;
                // Loss can precede delivery if the destination lease is gone.
                let envelope = json!({"lost":target});
                let published = store.publish_node(id, &envelope).await.unwrap();
                assert_eq!(published, state["lease"][holder]["live"] == true);
                if published {
                    assert_eq!(store.take_node_messages(id, 1).await.unwrap(), [envelope]);
                }
                assert!(store.take_node_messages(id, 1).await.unwrap().is_empty());
            }
            "await_request" => {
                selected = Some((hub, connection.clone()));
                let _gate = hub.registration.lock().await;
                let send = hub.send_request(reg, identity, request("req"));
                tokio::pin!(send);
                assert!(futures_util::poll!(&mut send).is_pending());
            }
            "expire_request" => deadline = now_ms() - 1,
            "release_gate" => {
                if let Some((owner, connection)) = selected.take() {
                    let result = owner
                        .dispatch(Envelope::Request {
                            source: "remote-caller".into(),
                            registration_id: reg.clone(),
                            connection_id: connection,
                            expires_at: deadline,
                            message: request("req"),
                        })
                        .await;
                    if let Err(error) = result {
                        assert_eq!(error.code, "machine_offline");
                        assert!(!owner.cluster.as_ref().unwrap().ready());
                    }
                    assert_eq!(
                        owner.inner.lock().await.forwarded.contains_key("req"),
                        state["side"]["request"] == "queued"
                    );
                }
            }
            _ => panic!("unknown route action {op}"),
        }
        for (name, owner) in &hubs {
            assert_eq!(
                owner.is_current(reg, identity).await,
                holder == *name && route["authority"] == true
            );
        }
        let sent = hubs["n2"]
            .send_request(&sibling.id, "sibling", ControlMessage::Ping)
            .await;
        assert_eq!(sent.is_ok(), state["side"]["sibling"] == true);
        assert_eq!(
            matches!(sibling_socket.try_recv(), Ok(ControlMessage::Ping)),
            sent.is_ok()
        );
    }
    let last = states.last().unwrap();
    if last["route"]["link"] == true && last["route"]["authority"] == true {
        let socket = socket.as_mut().unwrap();
        for key in ["a", "b", "c"] {
            let expected = last["queue"][key].as_str().unwrap();
            if !expected.is_empty() {
                check_command(
                    next_command(socket).unwrap(),
                    expected,
                    &last["capture"],
                    &peers,
                );
            }
        }
        assert!(next_command(socket).is_none());
    }
    for id in [N1, N2] {
        store.release_node(id).await.unwrap();
    }
}

fn next_command(socket: &mut sockets::Receiver) -> Option<ControlMessage> {
    loop {
        match socket.try_recv_outbound().ok()? {
            Outbound::Message(message) => return Some(*message),
            // A second reconciliation schedules a fresh read after the first
            // leaves its FIFO slot. It isn't itself a wire message.
            Outbound::Reconcile => {}
            Outbound::Reconnect => panic!("unexpected daemon reconnect"),
        }
    }
}

fn check_command(
    message: ControlMessage,
    label: &str,
    capture: &Value,
    peers: &HashMap<&str, String>,
) {
    match message {
        ControlMessage::Request { id, .. } => assert_eq!(id, label),
        ControlMessage::ReconcilePeers { peers: snapshot } => {
            assert_eq!(label, "snap");
            let expected = peers
                .iter()
                .filter_map(|(key, id)| {
                    (capture[format!("seen_{key}")] == true
                        && capture[format!("rev_{key}")] == false
                        && capture[format!("exp_{key}")] == false)
                        .then_some(id)
                })
                .collect::<BTreeSet<_>>();
            assert_eq!(
                snapshot
                    .iter()
                    .map(|auth| &auth.peer_id)
                    .collect::<BTreeSet<_>>(),
                expected
            );
        }
        _ => panic!("unexpected message for {label}"),
    }
}
