use rtc::peer_connection::transport::RTCIceCandidateType;

use super::*;

async fn forward_candidates_until_input_opens(peer: &Peer, remote: &Peer, side: &str) {
    let mut relay_candidate = false;
    loop {
        match peer.next_event().await.unwrap().expect("peer closed") {
            PeerEvent::IceCandidate(Some(candidate)) => {
                assert!(
                    candidate.candidate.contains(" typ relay"),
                    "{side} gathered a direct candidate"
                );
                relay_candidate = true;
                remote.add_ice_candidate(candidate).await.unwrap();
            }
            PeerEvent::IceCandidate(None) => assert!(
                relay_candidate,
                "{side} finished gathering without a TURN relay candidate"
            ),
            PeerEvent::DataChannelOpen { label } if label == "deskfleet-input" => return,
            PeerEvent::StateChanged(PeerState::Failed) => panic!("{side} connection failed"),
            PeerEvent::Error { message, .. } => panic!("{side}: {message}"),
            _ => {}
        }
    }
}

#[tokio::test]
#[ignore = "requires DESKFLEET_TEST_TURN_URL, DESKFLEET_TEST_TURN_USERNAME and DESKFLEET_TEST_TURN_PASSWORD"]
async fn desktop_video_and_input_over_turn_only() {
    let config = PeerConfig {
        ice_servers: vec![IceServer {
            urls: vec![std::env::var("DESKFLEET_TEST_TURN_URL").unwrap()],
            username: std::env::var("DESKFLEET_TEST_TURN_USERNAME").unwrap(),
            credential: std::env::var("DESKFLEET_TEST_TURN_PASSWORD").unwrap(),
        }],
        relay_only: true,
        video: Some(VideoCodec::H264),
        ..Default::default()
    };
    let viewer = Peer::new_video_receiver(config.clone()).await.unwrap();
    let host = Peer::new(config).await.unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        viewer
            .create_data_channel("deskfleet-input".into())
            .await
            .unwrap();
        let offer = viewer.create_offer().await.unwrap();
        let answer = host.answer_offer(offer).await.unwrap();
        viewer.accept_answer(answer).await.unwrap();
        tokio::join!(
            forward_candidates_until_input_opens(&viewer, &host, "viewer"),
            forward_candidates_until_input_opens(&host, &viewer, "host"),
        );
        for peer in [&viewer, &host] {
            let ice = peer.pc.sctp().await.unwrap().transport().ice_transport();
            let pair = ice.get_selected_candidate_pair().await.unwrap().unwrap();
            assert_eq!(pair.local().typ, RTCIceCandidateType::Relay);
        }
        super::weak_network::assert_desktop_delivery(&viewer, &host).await;
    })
    .await
    .expect("desktop input and video must cross the configured TURN relay");
    viewer.close().await.unwrap();
    host.close().await.unwrap();
}
