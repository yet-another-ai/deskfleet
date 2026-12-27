use std::net::SocketAddr;

use rtc::ice::candidate::unmarshal_candidate;
use rtc::peer_connection::transport::RTCIceCandidate;
use rtc::shared::marshal::Unmarshal;
use tokio::net::UdpSocket;
use tokio::time::{sleep, timeout};

use super::*;

mod matrix;

const INPUT: &str = "deskfleet-input";

fn trickle_only(sdp: &str) -> String {
    sdp.split_inclusive('\n')
        .filter(|line| {
            !line.starts_with("a=candidate:") && line.trim_end() != "a=end-of-candidates"
        })
        .collect()
}

// Signal only the proxy's port. The loopback-only peer has a single UDP
// endpoint, so no interface on the test runner can provide a faster route.
async fn advertise_via(peer: &Peer, remote: &Peer, proxy: SocketAddr) -> SocketAddr {
    loop {
        match peer.next_event().await.unwrap().unwrap() {
            PeerEvent::IceCandidate(Some(mut candidate)) => {
                let local =
                    unmarshal_candidate(candidate.candidate.strip_prefix("candidate:").unwrap())
                        .unwrap();
                let endpoint = local.addr();
                assert_eq!(endpoint.ip(), proxy.ip());
                let mut advertised = RTCIceCandidate::from(&local);
                advertised.port = proxy.port();
                candidate.candidate = advertised.to_json().unwrap().candidate;
                remote.add_ice_candidate(candidate).await.unwrap();
                return endpoint;
            }
            PeerEvent::Error { message, .. } => panic!("gathering ICE: {message}"),
            PeerEvent::IceCandidate(None) => panic!("no loopback ICE candidate"),
            _ => {}
        }
    }
}

async fn forward_after_initial_loss(source: &UdpSocket, destination: &UdpSocket) {
    let mut packet = vec![0; 65_535];
    // Both paths lose more than five seconds of checks. Each side must still
    // send another check after the route recovers to bootstrap DTLS and SCTP.
    for _ in 0..30 {
        let dropped = source.recv(&mut packet).await.unwrap();
        assert!(rtc::stun::message::is_stun_message(&packet[..dropped]));
    }
    loop {
        let size = source.recv(&mut packet).await.unwrap();
        sleep(Duration::from_millis(50)).await;
        destination.send(&packet[..size]).await.unwrap();
    }
}

async fn wait_for_input(peer: &Peer) {
    loop {
        match peer.next_event().await.unwrap().unwrap() {
            PeerEvent::DataChannelOpen { label } if label == INPUT => return,
            PeerEvent::Error { message, .. } => panic!("opening desktop input: {message}"),
            PeerEvent::StateChanged(PeerState::Failed) => panic!("desktop ICE/DTLS failed"),
            _ => {}
        }
    }
}

pub(super) async fn assert_desktop_delivery(viewer: &Peer, host: &Peer) {
    let input = r#"{"type":"releaseAll"}"#;
    viewer.send_text(INPUT, input).await.unwrap();
    assert_eq!(
        next_data(host).await,
        (INPUT.into(), Bytes::from_static(input.as_bytes()), true)
    );

    let mut video = viewer.take_video_receiver().unwrap();
    let samples = async {
        let period = Duration::from_millis(50);
        loop {
            host.write_video(Bytes::from_static(&[0, 0, 0, 1, 0x65, 0xab, 0xcd]), period)
                .await
                .unwrap();
            sleep(period).await;
        }
    };
    let received = tokio::select! {
        () = samples => unreachable!(),
        result = timeout(Duration::from_secs(5), video.next_packet()) =>
            result.expect("input arrived but the viewer did not receive video").unwrap().unwrap(),
    };
    let mut packet = received.data;
    let rtp = rtc::rtp::Packet::unmarshal(&mut packet).unwrap();
    assert!(rtp.header.marker);
    assert_eq!(rtp.payload.as_ref(), &[0x65, 0xab, 0xcd]);
}

#[tokio::test]
async fn desktop_video_and_input_connect_after_lost_ice_checks_on_a_slow_path() {
    let config = PeerConfig {
        video: Some(VideoCodec::H264),
        ..Default::default()
    };
    let viewer = Peer::new_loopback_for_test(config.clone(), true)
        .await
        .unwrap();
    let host = Peer::new_loopback_for_test(config, false).await.unwrap();
    timeout(Duration::from_secs(20), async {
        let viewer_side = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let host_side = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        viewer.create_data_channel(INPUT.into()).await.unwrap();
        let offer = viewer.create_offer().await.unwrap();
        let answer = host.answer_offer(trickle_only(&offer)).await.unwrap();
        viewer.accept_answer(trickle_only(&answer)).await.unwrap();

        let viewer_addr = advertise_via(&viewer, &host, host_side.local_addr().unwrap()).await;
        let host_addr = advertise_via(&host, &viewer, viewer_side.local_addr().unwrap()).await;
        viewer_side.connect(viewer_addr).await.unwrap();
        host_side.connect(host_addr).await.unwrap();

        let desktop = async {
            tokio::join!(wait_for_input(&host), wait_for_input(&viewer));
            for (peer, socket) in [(&viewer, &viewer_side), (&host, &host_side)] {
                let ice = peer.pc.sctp().await.unwrap().transport().ice_transport();
                let pair = ice.get_selected_candidate_pair().await.unwrap().unwrap();
                assert_eq!(pair.remote().port, socket.local_addr().unwrap().port());
                assert!(peer.round_trip_time().await.is_some());
            }
            assert_desktop_delivery(&viewer, &host).await;
        };
        tokio::select! {
            () = desktop => {},
            () = forward_after_initial_loss(&viewer_side, &host_side) => unreachable!(),
            () = forward_after_initial_loss(&host_side, &viewer_side) => unreachable!(),
        }
    })
    .await
    .expect("desktop input and first video packet must arrive over the impaired UDP path");
    viewer.close().await.unwrap();
    host.close().await.unwrap();
}
