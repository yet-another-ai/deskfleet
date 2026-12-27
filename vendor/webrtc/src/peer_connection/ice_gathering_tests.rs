use super::*;
use crate::runtime::MockRuntime;
use std::sync::mpsc;
use std::time::Duration;

struct GatheringEvents {
    candidates: mpsc::Sender<RTCIceCandidateType>,
    complete: mpsc::Sender<()>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for GatheringEvents {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        let _ = self.candidates.send(event.candidate.typ);
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.complete.send(());
        }
    }
}

#[test]
fn stalled_dns_allows_host_trickle_then_completes_at_the_lookup_deadline() {
    let (requests, dns) = mpsc::channel();
    let mut runtime = MockRuntime::new();
    runtime.stalled_dns = Some(requests);
    let clock = runtime.clock();
    let (candidates, hosts) = mpsc::channel();
    let (complete, finished) = mpsc::channel();
    // The wall-clock bound only catches a stuck test. Protocol time stays frozen.
    let wait = Duration::from_secs(3);

    futures::executor::block_on(async {
        let pc = PeerConnectionBuilder::new()
            .with_runtime(Arc::new(runtime))
            .with_udp_addrs(vec!["127.0.0.1:0"])
            .with_handler(Arc::new(GatheringEvents {
                candidates,
                complete,
            }))
            .with_setting_engine(
                SettingEngineBuilder::new()
                    .with_multicast_dns_mode(MulticastDnsMode::Disabled)
                    .build(),
            )
            .with_configuration(
                RTCConfigurationBuilder::new()
                    .with_ice_servers(vec![
                        RTCIceServer::default()
                            .with_urls(vec![
                                "stun:one.example".into(),
                                "turn:one.example?transport=tcp".into(),
                                "turn:two.example?transport=udp".into(),
                            ])
                            .with_username("user".into())
                            .with_credential("test".into()),
                    ])
                    .build(),
            )
            .build()
            .await
            .unwrap();
        let _channel = pc.create_data_channel("probe", None).await.unwrap();
        pc.set_local_description(pc.create_offer(None).await.unwrap())
            .await
            .unwrap();

        assert_eq!(hosts.recv_timeout(wait).unwrap(), RTCIceCandidateType::Host);
        let mut requested = [
            dns.recv_timeout(wait).unwrap(),
            dns.recv_timeout(wait).unwrap(),
        ];
        requested.sort();
        assert_eq!(requested, ["one.example:3478", "two.example:3478"]);
        assert!(matches!(
            finished.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));

        clock.advance(Duration::from_secs(5));
        finished
            .recv_timeout(wait)
            .expect("both DNS lookups time out together");
        assert!(matches!(dns.try_recv(), Err(mpsc::TryRecvError::Empty)));
        pc.close().await.unwrap();
    });
}
