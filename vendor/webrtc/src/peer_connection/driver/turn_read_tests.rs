use super::*;
use crate::peer_connection::transport::turn_relayer::tests::allocated_relayer_with_data_indication;
use crate::peer_connection::{StatsSelector, new_test_peer_connection};

#[test]
fn one_turn_indication_reaches_the_core_in_the_same_event_pass() {
    let rtp = [0x80, 96, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
    let (relayer, packet) = allocated_relayer_with_data_indication(&rtp);
    futures::executor::block_on(async {
        let (inner, _rx) = new_test_peer_connection().await;
        let mut driver = PeerConnectionDriver::<SocketAddr>::new(
            inner.clone(),
            vec![],
            vec![],
            MulticastDnsMode::Disabled,
            vec![],
            RTCIceTransportPolicy::Relay,
            rtc::crypto::default_provider().unwrap(),
            false,
            None,
        );
        driver.turn_relayer = relayer;
        driver.handle_read(packet).await.unwrap();
        driver.poll_events().await.unwrap();

        // Count the decapsulated datagram at the core's input, before any timer
        // or further incoming packet can wake the driver again.
        let report = inner
            .core
            .lock()
            .await
            .get_stats(inner.runtime.now(), StatsSelector::None);
        let transport = report.transport().unwrap();
        assert_eq!(transport.packets_received, Some(1));
        assert_eq!(transport.bytes_received, Some(rtp.len() as u64));
    });
}
