//! fixed4-v1 logical stream closure must preserve every physical SCTP lane.
//! The registry replay owns stream IDs, grant admission and fallback.
use super::*;
use serde_json::Value;
use std::collections::HashSet;

#[path = "../../../../../scripts/quint-traces.rs"]
mod itf;

const LANES: [&str; 4] = [
    "deskfleet-mux-control",
    "deskfleet-mux-agent",
    "deskfleet-mux-terminal",
    "deskfleet-mux-bulk",
];

async fn fixed4() -> (Peer, Peer) {
    let left = Peer::new_loopback_for_test(PeerConfig::default(), false)
        .await
        .unwrap();
    let right = Peer::new_loopback_for_test(PeerConfig::default(), false)
        .await
        .unwrap();
    for lane in LANES {
        left.create_data_channel(lane.into()).await.unwrap();
    }
    let offer = left.create_offer().await.unwrap();
    let answer = right.answer_offer(offer).await.unwrap();
    left.accept_answer(answer).await.unwrap();
    let mut opened = HashSet::new();
    while opened.len() < LANES.len() * 2 {
        let (side, other, event) = tokio::select! {
            event = left.next_event() => (0, &right, event),
            event = right.next_event() => (1, &left, event),
        };
        match event.unwrap().unwrap() {
            PeerEvent::IceCandidate(Some(candidate)) => {
                other.add_ice_candidate(candidate).await.unwrap()
            }
            PeerEvent::DataChannelOpen { label } => {
                assert!(LANES.contains(&label.as_str()));
                assert!(opened.insert((side, label)));
            }
            PeerEvent::Error { message, .. } => panic!("{message}"),
            _ => {}
        }
    }
    (left, right)
}

async fn run(states: &[Value]) {
    let mut pair = None;
    for state in states {
        let op = state["op"].as_str().unwrap();
        match op {
            "choose_fixed4" => pair = Some(fixed4().await),
            "revoke_peer" | "authorization_due" | "auth_failure" => {
                if let Some((left, right)) = pair.take() {
                    left.close().await.unwrap();
                    assert!(left.channels.lock().await.is_empty());
                    for lane in LANES {
                        assert!(left.send_text(lane, "retired").await.is_err());
                    }
                    right.close().await.unwrap();
                }
            }
            "init"
            | "signaling_down"
            | "signaling_up"
            | "unsupported_profile"
            | "open_as"
            | "close_as"
            | "business_request"
            | "accept_work" => {}
            _ => panic!("unexpected Mux action {op}"),
        }
        assert_eq!(state["mode"]["peer_open"], pair.is_some());
        if let Some((left, right)) = &pair {
            assert_eq!(left.channels.lock().await.len(), LANES.len());
            for lane in LANES {
                left.send_text(lane, op).await.unwrap();
                assert_eq!(
                    next_data(right).await,
                    (lane.into(), Bytes::copy_from_slice(op.as_bytes()), true)
                );
            }
        }
    }
    if let Some((left, right)) = pair {
        left.close().await.unwrap();
        right.close().await.unwrap();
    }
}

#[tokio::test]
async fn mux_streams() {
    itf::replay("mux_streams", async |states| {
        tokio::time::timeout(Duration::from_secs(20), run(states))
            .await
            .unwrap();
    })
    .await;
}
