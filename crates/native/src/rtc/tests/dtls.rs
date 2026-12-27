use std::time::Instant;

use webrtc::peer_connection::StatsSelector;

use super::*;

pub(super) async fn assert_version(peer: &Peer, version: DtlsVersion) {
    let expected = match version {
        DtlsVersion::V1_3 => "FEFC",
        DtlsVersion::V1_2 => "FEFD",
        _ => panic!("unexpected DTLS version {version:?}"),
    };
    let stats = peer.pc.get_stats(Instant::now(), StatsSelector::None).await;
    assert_eq!(
        stats.transport().unwrap().tls_version.as_deref(),
        Some(expected)
    );
}

async fn check_handshake(version: DtlsVersion, groups: &[NamedCurve], remote_offers: bool) {
    let native = Peer::new_loopback_for_test(PeerConfig::default(), false)
        .await
        .unwrap();
    let remote = Peer::build_with_udp_addrs(
        PeerConfig::default(),
        Default::default(),
        false,
        vec!["127.0.0.1:0"],
        peer_settings()
            .with_dtls_version_range(version, version)
            .with_dtls_named_curves(groups.to_vec())
            .build(),
    )
    .await
    .unwrap();
    if remote_offers {
        connect(&remote, &native).await;
    } else {
        connect(&native, &remote).await;
    }
    assert_version(&native, version).await;
    assert_version(&remote, version).await;
    native.send_text("operations", "ready").await.unwrap();
    assert_eq!(next_data(&remote).await.1, "ready");
    native.close().await.unwrap();
    remote.close().await.unwrap();
}

#[tokio::test]
async fn native_peers_support_hybrid_dtls_in_both_roles() {
    // Transport stats expose only the version. Restrict the other peer to
    // one group so a classical DTLS 1.3 handshake cannot pass this test.
    for remote_offers in [false, true] {
        check_handshake(
            DtlsVersion::V1_3,
            &[NamedCurve::X25519MlKem768],
            remote_offers,
        )
        .await;
    }
}

#[tokio::test]
async fn native_peers_interoperate_with_classical_dtls() {
    for version in [DtlsVersion::V1_3, DtlsVersion::V1_2] {
        for remote_offers in [false, true] {
            check_handshake(
                version,
                &[NamedCurve::X25519, NamedCurve::P256],
                remote_offers,
            )
            .await;
        }
    }
}
