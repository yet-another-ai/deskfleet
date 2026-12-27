use super::*;
use std::collections::BTreeSet;

#[tokio::test]
async fn server_inbox_progress() {
    itf::replay("server_inbox_progress", async |states| {
        tokio::time::timeout(Duration::from_secs(2), run(states))
            .await
            .unwrap();
    })
    .await;
}

async fn run(states: &[Value]) {
    let hub = Hub::default();
    let (tx, mut hints) = sockets::channel(2);
    let (shutdown, closed) = watch::channel(None);
    hub.add_client("viewer", "user", "healthy", tx, shutdown)
        .await
        .unwrap();
    let (tx, mut slow) = sockets::channel(1);
    tx.try_send(ControlMessage::Ping).unwrap();
    hub.add_client("busy", "user", "slow", tx, watch::channel(None).0)
        .await
        .unwrap();

    let (controls, mut deliveries) = mpsc::channel(1);
    let mut stalled = None;
    let mut barrier = None;
    let mut delivered = false;
    let mut refreshed = BTreeSet::new();
    for (prev, state) in states.iter().zip(&states[1..]) {
        // Reset the cooperative scheduling budget before polling a gated send.
        tokio::task::yield_now().await;
        match state["op"].as_str().unwrap() {
            "command" => {
                enqueue(
                    &hub,
                    &controls,
                    Envelope::Notify {
                        audience: Audience::Login("busy".into()),
                        message: ControlMessage::Pong,
                    },
                )
                .await
                .unwrap();
                let mut send = Box::pin(hub.dispatch(deliveries.try_recv().unwrap().envelope));
                if state["stalled"] == true {
                    assert!(futures_util::poll!(&mut send).is_pending());
                    stalled = Some(send);
                } else {
                    send.await.unwrap();
                    delivered = matches!(slow.try_recv(), Ok(ControlMessage::Pong));
                }
            }
            "release" => {
                assert!(matches!(slow.try_recv(), Ok(ControlMessage::Ping)));
                if let Some(send) = stalled.take() {
                    send.await.unwrap();
                    delivered = matches!(slow.try_recv(), Ok(ControlMessage::Pong));
                }
            }
            "hint" => {
                enqueue(
                    &hub,
                    &controls,
                    Envelope::Notify {
                        audience: Audience::Login("viewer".into()),
                        message: ControlMessage::CatalogChanged {
                            team_id: "team".into(),
                            machine_id: "machine".into(),
                            session_id: Some(state["hint_id"].to_string()),
                        },
                    },
                )
                .await
                .unwrap();
                assert!(
                    deliveries.is_empty(),
                    "refresh blocked behind a critical send"
                );
            }
            "hints" => {
                let mut observed = BTreeSet::new();
                let mut wide = false;
                while let Ok(message) = hints.try_recv() {
                    let ControlMessage::CatalogChanged { session_id, .. } = message else {
                        panic!()
                    };
                    if let Some(id) = session_id {
                        assert!(observed.insert(id.parse::<u64>().unwrap()));
                    } else {
                        assert!(!wide);
                        wide = true;
                    }
                }
                assert_eq!(prev["wide"], wide);
                assert_eq!(observed, ids(&prev["pending"]));
                refreshed.extend(observed);
                if wide {
                    refreshed.extend([1, 2, 3]);
                }
            }
            "disconnect" => {
                let mut fence = Box::pin(enqueue(
                    &hub,
                    &controls,
                    Envelope::Disconnect {
                        audience: Audience::Login("viewer".into()),
                    },
                ));
                assert!(futures_util::poll!(&mut fence).is_pending());
                barrier = Some(fence);
            }
            "close" => {
                let delivery = deliveries.try_recv().unwrap();
                hub.dispatch(delivery.envelope).await.unwrap();
                delivery.fence.unwrap().send(()).unwrap();
                barrier.take().unwrap().await.unwrap();
            }
            "quiet" => {}
            op => panic!("unknown inbox action {op}"),
        }
        assert_eq!(state["closed"], *closed.borrow() == Some(4401));
        assert_eq!(state["delivered"], delivered);
        assert_eq!(ids(&state["refreshed"]), refreshed);
    }
}

fn ids(set: &Value) -> BTreeSet<u64> {
    serde_json::from_value(set.clone()).unwrap()
}
