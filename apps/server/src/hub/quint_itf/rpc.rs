use super::*;

#[tokio::test]
async fn rpc_replacement() {
    replay_pg("rpc_replacement", run).await;
}

async fn run(store: &ControlStore, states: &[Value]) {
    let (machine, _) = registration(store).await;
    let reg = &machine.id;
    let hub = node(store, N1).await;
    let caller = node(store, N2).await;
    let (tx, mut socket) = sockets::channel(2);
    let (shutdown, stopped) = watch::channel(None);
    hub.add_daemon(
        reg,
        &machine.team_id,
        &machine.machine_id,
        "old",
        tx,
        shutdown,
    )
    .await
    .unwrap();
    let mut gate = None;
    let mut displaced = HashMap::new();
    let mut waiting = HashMap::new();
    let mut connections = HashMap::new();
    let mut settled = HashMap::new();
    for state in states {
        let s = &state["s"];
        let id = state["target"].as_str().unwrap();
        let local = s["requests"][id]["caller"] == "local";
        match state["op"].as_str().unwrap() {
            "init" => {}
            "select_as" => {
                let connection = caller.route(reg).await.unwrap().unwrap().connection_id;
                assert_eq!(s["requests"][id]["connection"], connection);
                connections.insert(id, connection);
            }
            "admit_as" => {
                let connection = &connections[id];
                let (response, receiver) = oneshot::channel();
                waiting.insert(id, receiver);
                let owner = if local { &hub } else { &caller };
                owner.inner.lock().await.pending.insert(
                    id.into(),
                    Pending {
                        registration_id: reg.clone(),
                        node_id: N1.into(),
                        connection_id: connection.clone(),
                        response,
                    },
                );
                if local {
                    if let Err(error) = hub.send_request(reg, connection, request(id)).await {
                        let pending = hub.inner.lock().await.pending.remove(id).unwrap();
                        pending.response.send(Err(error)).unwrap();
                    }
                } else {
                    hub.dispatch(Envelope::Request {
                        source: N2.into(),
                        registration_id: reg.clone(),
                        connection_id: connection.clone(),
                        expires_at: now_ms() + 55_000,
                        message: request(id),
                    })
                    .await
                    .unwrap();
                }
                if s["requests"][id]["phase"] == "pending" {
                    assert!(
                        matches!(socket.try_recv(), Ok(ControlMessage::Request { id: sent, .. }) if sent == id)
                    );
                }
                assert!(socket.try_recv().is_err());
            }
            "replace_socket" => {
                gate = Some(hub.registration.lock().await);
                let (sender, rx) = sockets::channel(2);
                socket = rx;
                displaced.extend(
                    hub.install_daemon(
                        reg,
                        Daemon {
                            team_id: machine.team_id.clone(),
                            public_machine_id: machine.machine_id.clone(),
                            connection_id: "new".into(),
                            sender,
                            shutdown: watch::channel(None).0,
                        },
                    )
                    .await,
                );
                assert_eq!(*stopped.borrow(), Some(1012));
                let admission = hub.send_request(reg, "new", ControlMessage::Ping);
                tokio::pin!(admission);
                assert!(futures_util::poll!(&mut admission).is_pending());
            }
            "publish_route" => {
                hub.claim_daemon_route(reg, "new").await.0.unwrap();
                drop(gate.take().unwrap());
            }
            "cleanup_previous" => {
                hub.remove_daemon(reg, "old").await;
            }
            "forward_offline_as" => {
                hub.fail_forwarded_requests(vec![(id.into(), displaced.remove(id).unwrap())])
                    .await;
            }
            op @ ("reply_old" | "reply_new") => {
                let sender = op.strip_prefix("reply_").unwrap();
                hub.response(reg, sender, id, Ok(json!(sender))).await;
            }
            op => panic!("unknown RPC action {op}"),
        }
        for message in store.take_node_messages(N2, 8).await.unwrap() {
            caller
                .dispatch(serde_json::from_value(message).unwrap())
                .await
                .unwrap();
        }
        let route = store
            .machine_route(reg)
            .await
            .unwrap()
            .map(|r| r.connection_id)
            .unwrap_or_default();
        assert_eq!(s["route"], route);
        let routes = hub.inner.lock().await;
        assert_eq!(s["socket"], routes.daemons[reg].connection_id);
        for key in ["r1", "r2"] {
            let expected = &s["requests"][key];
            let phase = expected["phase"].as_str().unwrap();
            let remote = expected["caller"] == "remote";
            assert_eq!(
                routes.pending.contains_key(key),
                !remote && phase == "pending"
            );
            assert_eq!(
                routes.forwarded.contains_key(key),
                remote && phase == "pending"
            );
            assert_eq!(displaced.contains_key(key), phase == "forwarding_offline");
            if let Some(rx) = waiting.get_mut(key) {
                match rx.try_recv() {
                    Ok(result) => {
                        waiting.remove(key);
                        settled.insert(key, result);
                    }
                    Err(oneshot::error::TryRecvError::Empty) => {}
                    Err(error) => panic!("lost caller {key}: {error}"),
                }
            }
            match phase {
                "ok" => assert_eq!(settled[key].as_ref().unwrap(), &expected["replied_by"]),
                "machine_offline" => assert_eq!(settled[key].as_ref().unwrap_err().code, phase),
                _ => assert!(!settled.contains_key(key)),
            }
        }
    }
    store.release_node(N1).await.unwrap();
    store.release_node(N2).await.unwrap();
}
