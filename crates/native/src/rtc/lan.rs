//! Direct-intranet (LAN) path verification and bounded active bandwidth probe.
//!
//! Automatic selection enables PyroWave when both endpoints are on an unmetered,
//! direct `host` ↔ `host` intranet link with low RTT and verified high
//! throughput (>= 200 Mbps by default).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};

use bytes::BytesMut;
use rtc::peer_connection::transport::{RTCIceCandidate, RTCIceCandidateType};
use rtc::statistics::StatsSelector;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, watch};
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelState};
use webrtc::peer_connection::{PeerConnection, transport::IceTransport};

use super::congestion::{PYROWAVE_DOWNGRADE_BANDWIDTH_BPS, PYROWAVE_MIN_BANDWIDTH_BPS};
use super::{LanPathStatus, PeerError, Result};

/// Reserved DataChannel label handled directly in Rust for LAN bandwidth probing.
pub const BW_PROBE_CHANNEL: &str = "deskfleet-bw-probe";

/// Maximum ICE round-trip time (10 ms) accepted as a local intranet path.
const MAX_LAN_RTT_SECS: f64 = 0.010;

/// Probe payload size (4 MiB) and chunk size (32 KiB, well under 64 KiB DC cap).
const PROBE_TOTAL_BYTES: usize = 4 * 1024 * 1024;
const PROBE_CHUNK_BYTES: usize = 32 * 1024;

/// Upper time bound for the sender burst so slow LAN links never stall.
const PROBE_SEND_WINDOW: Duration = Duration::from_millis(300);

/// Overall deadline for a viewer-initiated probe exchange.
const PROBE_TOTAL_TIMEOUT: Duration = Duration::from_secs(3);

/// Minimum measured LAN bandwidth (bits/sec) required to upgrade to PyroWave.
#[must_use]
pub fn pyrowave_min_bandwidth_bps() -> u64 {
    std::env::var("DESKFLEET_PYROWAVE_MIN_BANDWIDTH_BPS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(u64::from(PYROWAVE_MIN_BANDWIDTH_BPS))
}

/// Sustained bandwidth below this threshold (bits/sec) downgrades PyroWave back
/// to a standard inter-frame codec.
#[must_use]
pub fn pyrowave_downgrade_bandwidth_bps() -> u64 {
    std::env::var("DESKFLEET_PYROWAVE_DOWNGRADE_BANDWIDTH_BPS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(u64::from(PYROWAVE_DOWNGRADE_BANDWIDTH_BPS))
}

/// Return true if `ip` belongs strictly to a private intranet, link-local, or
/// loopback range (excluding public addresses and RFC 6598 CGNAT `100.64.0.0/10`,
/// which ISPs and WAN overlay VPNs commonly use).
#[must_use]
pub fn is_intranet_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_intranet_v4(v4),
        IpAddr::V6(v6) => is_intranet_v6(v6),
    }
}

fn is_intranet_v4(ip: Ipv4Addr) -> bool {
    ip.is_private() || ip.is_link_local() || ip.is_loopback()
}

fn is_intranet_v6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_intranet_v4(mapped);
    }
    ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
}

fn is_cgnat(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            a == 100 && (64..=127).contains(&b)
        }
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .is_some_and(|v4| is_cgnat(IpAddr::V4(v4))),
    }
}

/// Return true if two directly reachable `host` ↔ `host` ICE endpoint IPs belong
/// to the same local intranet:
/// - rejects RFC 6598 CGNAT (`100.64.0.0/10`, used by ISPs and WAN overlay VPNs) on either side,
/// - accepts when at least one side is strictly private / ULA / link-local / loopback
///   (covers dual-stack LANs where one host candidate is GUA and the other is ULA),
/// - accepts when both sides are IPv6 GUAs in the same `/64` LAN prefix.
#[must_use]
pub fn is_intranet_pair(local: IpAddr, remote: IpAddr) -> bool {
    if is_cgnat(local) || is_cgnat(remote) {
        return false;
    }
    if is_intranet_ip(local) || is_intranet_ip(remote) {
        return true;
    }
    match (local, remote) {
        (IpAddr::V6(a), IpAddr::V6(b)) => a.segments()[..4] == b.segments()[..4],
        _ => false,
    }
}

/// Inspect the ICE transport carrying the bandwidth probe. Candidates accepted
/// through SDP can be absent from the stats report, and nominated pair stats
/// can outlive a route change. Read endpoints from the selected transport pair.
async fn selected_path(
    pc: &dyn PeerConnection,
) -> Option<(
    Arc<dyn IceTransport>,
    rtc::peer_connection::transport::RTCIceCandidatePair,
    Option<Duration>,
)> {
    let transport = if let Some(sctp) = pc.sctp().await {
        sctp.transport()
    } else if let Some(receiver) = pc.get_receivers().await.first()
        && let Ok(Some(transport)) = receiver.transport().await
    {
        transport
    } else if let Some(sender) = pc.get_senders().await.first()
        && let Ok(Some(transport)) = sender.transport().await
    {
        transport
    } else {
        return None;
    };
    let ice = transport.ice_transport();
    let pair = ice.get_selected_candidate_pair().await.ok()??;
    let local = pair.local();
    let remote = pair.remote();
    let report = pc.get_stats(Instant::now(), StatsSelector::None).await;
    let rtt_secs = report
        .candidate_pairs()
        .find(|stats| {
            stats.local_candidate_id == local.id && stats.remote_candidate_id == remote.id
        })
        .and_then(|stats| {
            (stats.responses_received > 0
                && stats.current_round_trip_time.is_finite()
                && stats.current_round_trip_time > 0.0)
                .then_some(stats.current_round_trip_time)
        });
    let rtt = rtt_secs.and_then(|s| Duration::try_from_secs_f64(s).ok());
    Some((ice, pair, rtt))
}

pub(super) async fn round_trip_time(pc: &dyn PeerConnection) -> Option<Duration> {
    selected_path(pc).await?.2
}

pub(super) async fn path_status(pc: &dyn PeerConnection) -> LanPathStatus {
    let Some((ice, pair, rtt)) = selected_path(pc).await else {
        return LanPathStatus::default();
    };
    let local = pair.local();
    let remote = pair.remote();
    let rtt_secs = rtt.map(|duration| duration.as_secs_f64());
    // A connectivity check can beat trickle signaling. ICE can then keep
    // using the peer-reflexive pair after the corresponding host is signaled.
    let remote_host = match remote.typ {
        RTCIceCandidateType::Host => true,
        RTCIceCandidateType::Prflx => ice.get_remote_candidates().await.is_ok_and(|candidates| {
            candidates
                .iter()
                .any(|candidate| is_matching_host(candidate, remote))
        }),
        _ => false,
    };
    let physical_lan = match (local.address.parse(), remote.address.parse()) {
        (Ok(local_ip), Ok(remote_ip)) => {
            is_intranet_pair(local_ip, remote_ip)
                && super::lan_nic::is_local_ip_physical_lan(local_ip, pyrowave_min_bandwidth_bps())
        }
        _ => false,
    };
    let is_direct_lan = local.typ == RTCIceCandidateType::Host
        && remote_host
        && physical_lan
        && rtt_secs.is_none_or(|rtt| rtt <= MAX_LAN_RTT_SECS);
    if !is_direct_lan {
        tracing::debug!(
            local_type = ?local.typ,
            remote_type = ?remote.typ,
            remote_host,
            physical_lan,
            ?rtt_secs,
            "selected ICE pair did not qualify as direct LAN"
        );
    }
    LanPathStatus {
        is_direct_lan,
        local_address: Some(local.address.clone()),
        remote_address: Some(remote.address.clone()),
        rtt_ms: rtt_secs.map(|s| s * 1000.0),
    }
}

fn is_matching_host(candidate: &RTCIceCandidate, selected: &RTCIceCandidate) -> bool {
    candidate.typ == RTCIceCandidateType::Host
        && candidate.port == selected.port
        && candidate.protocol == selected.protocol
        && candidate.component == selected.component
        && candidate.tcp_type == selected.tcp_type
        && candidate
            .address
            .parse::<IpAddr>()
            .is_ok_and(|ip| Ok(ip) == selected.address.parse())
}

/// Outcome of a LAN bandwidth probe on a desktop peer.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum LanProbeOutcome {
    /// Completed throughput measurement in bits per second.
    Measured(u64),
    /// An endpoint has not verified a direct, low-RTT LAN path yet.
    PathNotReady,
    /// An endpoint reported a metered connection.
    Metered,
    /// The probe channel or a complete measurement was unavailable.
    Unavailable,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ProbeDenial {
    NotLan,
    Metered,
}

impl ProbeDenial {
    async fn check(pc: &dyn PeerConnection) -> Option<Self> {
        if crate::network_cost::is_network_metered().await {
            return Some(Self::Metered);
        }
        let status = path_status(pc).await;
        if status.is_direct_lan {
            None
        } else {
            tracing::debug!(?status, "LAN path not ready for bandwidth probe");
            Some(Self::NotLan)
        }
    }
}

impl From<ProbeDenial> for LanProbeOutcome {
    fn from(reason: ProbeDenial) -> Self {
        match reason {
            ProbeDenial::NotLan => Self::PathNotReady,
            ProbeDenial::Metered => Self::Metered,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ProbeMessage {
    Probe {
        bytes: usize,
    },
    Done {
        #[serde(rename = "bytesSent")]
        bytes_sent: usize,
    },
    Denied {
        reason: ProbeDenial,
    },
}

/// Shared holder populated right after `PeerConnectionBuilder::build()` so the
/// incoming DataChannel handler can inspect live ICE stats on the responder.
#[derive(Clone, Default)]
pub(super) struct PeerConnectionSlot(Arc<OnceLock<Weak<dyn PeerConnection>>>);

impl PeerConnectionSlot {
    pub(super) fn set(&self, pc: &Arc<dyn PeerConnection>) {
        let _ = self.0.set(Arc::downgrade(pc));
    }

    pub(super) fn upgrade(&self) -> Option<Arc<dyn PeerConnection>> {
        self.0.get().and_then(Weak::upgrade)
    }
}

/// Holds the viewer's pre-negotiated `deskfleet-bw-probe` DataChannel.
#[derive(Clone, Default)]
pub(super) struct ProbeChannelSlot(Arc<Mutex<Option<Arc<dyn DataChannel>>>>);

impl ProbeChannelSlot {
    pub(super) async fn set(&self, channel: Arc<dyn DataChannel>) {
        *self.0.lock().await = Some(channel);
    }

    pub(super) async fn get(&self) -> Option<Arc<dyn DataChannel>> {
        self.0.lock().await.clone()
    }

    pub(super) async fn clear(&self) {
        *self.0.lock().await = None;
    }
}

/// Daemon-side responder for the reserved `deskfleet-bw-probe` DataChannel.
///
/// Never sends probe traffic unless the daemon independently confirms the
/// peer's active ICE pair is a direct intranet path and the OS connection is
/// unmetered.
pub(super) fn spawn_probe_responder(
    channel: Arc<dyn DataChannel>,
    pc_slot: PeerConnectionSlot,
    mut closed: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let result: std::result::Result<(), Box<dyn std::error::Error + Send + Sync>> = async {
            loop {
                let event = tokio::select! {
                    biased;
                    _ = closed.changed() => return Ok(()),
                    event = channel.poll() => event,
                };
                match event {
                    Some(DataChannelEvent::OnMessage(message)) if message.is_string => {
                        let Ok(text) = std::str::from_utf8(&message.data) else {
                            return Ok(());
                        };
                        let Ok(ProbeMessage::Probe { bytes }) = serde_json::from_str(text) else {
                            return Ok(());
                        };

                        let Some(pc) = pc_slot.upgrade() else {
                            return Ok(());
                        };
                        if let Some(reason) = ProbeDenial::check(pc.as_ref()).await {
                            let reply = serde_json::to_string(&ProbeMessage::Denied { reason })?;
                            let _ = channel.try_send_text(&reply).await;
                            continue;
                        }

                        let target_bytes = bytes.clamp(PROBE_CHUNK_BYTES, PROBE_TOTAL_BYTES);
                        let chunk = vec![0x5Au8; PROBE_CHUNK_BYTES];
                        let started = Instant::now();
                        let mut sent = 0usize;
                        let mut full_spins = 0u32;

                        while sent < target_bytes && started.elapsed() < PROBE_SEND_WINDOW {
                            if *closed.borrow() {
                                return Ok(());
                            }
                            let remaining = target_bytes - sent;
                            let len = remaining.min(PROBE_CHUNK_BYTES);
                            match channel.try_send(BytesMut::from(&chunk[..len])).await {
                                Ok(()) => {
                                    sent += len;
                                    full_spins = 0;
                                }
                                Err(webrtc::error::Error::ErrSendBufferFull) => {
                                    full_spins += 1;
                                    // Yield immediately so Windows' 15.6 ms sleep granularity
                                    // does not artificially throttle Gigabit+ LAN probes.
                                    if full_spins <= 64 {
                                        tokio::task::yield_now().await;
                                    } else {
                                        tokio::time::sleep(Duration::from_millis(1)).await;
                                    }
                                }
                                Err(_) => return Ok(()),
                            }
                        }

                        let done = serde_json::to_string(&ProbeMessage::Done { bytes_sent: sent })?;
                        let wait_deadline = Instant::now() + Duration::from_millis(500);
                        while Instant::now() < wait_deadline {
                            match channel.try_send_text(&done).await {
                                Ok(()) => break,
                                Err(webrtc::error::Error::ErrSendBufferFull) => {
                                    tokio::task::yield_now().await;
                                }
                                Err(_) => return Ok(()),
                            }
                        }
                    }
                    Some(DataChannelEvent::OnClose | DataChannelEvent::OnError) | None => {
                        return Ok(());
                    }
                    _ => {}
                }
            }
        }
        .await;
        if let Err(error) = result {
            tracing::debug!(%error, "LAN bandwidth probe responder ended");
        }
    });
}

/// Viewer-side active bandwidth probe over the pre-negotiated `deskfleet-bw-probe`
/// DataChannel. Both ends check their own path before the responder sends data.
pub(super) async fn run_probe_client(
    channel: Arc<dyn DataChannel>,
    mut closed: watch::Receiver<bool>,
    pc: &dyn PeerConnection,
) -> Result<LanProbeOutcome> {
    if let Some(reason) = ProbeDenial::check(pc).await {
        return Ok(reason.into());
    }
    let deadline = tokio::time::Instant::now() + PROBE_TOTAL_TIMEOUT;

    // Wait for the channel to open if negotiation just finished.
    while channel.ready_state().await? != RTCDataChannelState::Open {
        tokio::select! {
            biased;
            _ = closed.changed() => return Err(PeerError::Closed),
            _ = tokio::time::sleep_until(deadline) => return Ok(LanProbeOutcome::Unavailable),
            event = channel.poll() => match event {
                Some(DataChannelEvent::OnOpen) => break,
                Some(DataChannelEvent::OnClose | DataChannelEvent::OnError) | None => return Ok(LanProbeOutcome::Unavailable),
                _ => {}
            }
        }
    }

    let request = serde_json::to_string(&ProbeMessage::Probe {
        bytes: PROBE_TOTAL_BYTES,
    })
    .map_err(|e| PeerError::Io(std::io::Error::other(e)))?;
    channel.try_send_text(&request).await?;

    let mut first_chunk_at: Option<Instant> = None;
    let mut received_bytes = 0usize;

    loop {
        tokio::select! {
            biased;
            _ = closed.changed() => return Err(PeerError::Closed),
            _ = tokio::time::sleep_until(deadline) => return Ok(LanProbeOutcome::Unavailable),
            event = channel.poll() => match event {
                Some(DataChannelEvent::OnMessage(message)) if !message.is_string => {
                    if first_chunk_at.is_none() {
                        first_chunk_at = Some(Instant::now());
                    }
                    received_bytes = received_bytes.saturating_add(message.data.len());
                }
                Some(DataChannelEvent::OnMessage(message)) if message.is_string => {
                    let Ok(text) = std::str::from_utf8(&message.data) else {
                        return Ok(LanProbeOutcome::Unavailable);
                    };
                    match serde_json::from_str::<ProbeMessage>(text) {
                        Ok(ProbeMessage::Done { bytes_sent }) => {
                            let Some(start) = first_chunk_at else {
                                return Ok(LanProbeOutcome::Unavailable);
                            };
                            if received_bytes != bytes_sent || received_bytes == 0 {
                                return Ok(LanProbeOutcome::Unavailable);
                            }
                            let elapsed = start.elapsed().max(Duration::from_millis(1));
                            let bps = ((received_bytes as f64) * 8.0 / elapsed.as_secs_f64()) as u64;
                            return Ok(LanProbeOutcome::Measured(bps));
                        }
                        Ok(ProbeMessage::Denied { reason }) => return Ok(reason.into()),
                        Err(_) | Ok(ProbeMessage::Probe { .. }) => {
                            return Ok(LanProbeOutcome::Unavailable);
                        }
                    }
                }
                Some(DataChannelEvent::OnClose | DataChannelEvent::OnError) | None => {
                    return Ok(LanProbeOutcome::Unavailable);
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_confirmation_requires_the_same_ice_endpoint() {
        use rtc::peer_connection::transport::{RTCIceProtocol, RTCIceTcpCandidateType};

        let selected = RTCIceCandidate {
            typ: RTCIceCandidateType::Prflx,
            address: "fd00::1".into(),
            port: 55555,
            component: 1,
            protocol: RTCIceProtocol::Udp,
            ..Default::default()
        };
        let host = RTCIceCandidate {
            typ: RTCIceCandidateType::Host,
            address: "fd00:0:0:0:0:0:0:1".into(),
            ..selected.clone()
        };
        assert!(is_matching_host(&host, &selected));
        for other in [
            RTCIceCandidate {
                address: "fd00::2".into(),
                ..host.clone()
            },
            RTCIceCandidate {
                port: 55556,
                ..host.clone()
            },
            RTCIceCandidate {
                component: 2,
                ..host.clone()
            },
            RTCIceCandidate {
                protocol: RTCIceProtocol::Tcp,
                ..host.clone()
            },
            RTCIceCandidate {
                tcp_type: RTCIceTcpCandidateType::Passive,
                ..host.clone()
            },
            RTCIceCandidate {
                typ: RTCIceCandidateType::Relay,
                ..host
            },
        ] {
            assert!(!is_matching_host(&other, &selected));
        }
    }

    #[test]
    fn distinguishes_remote_path_denial_from_metered_connection() {
        for (message, expected) in [
            (
                r#"{"type":"denied","reason":"not_lan"}"#,
                LanProbeOutcome::PathNotReady,
            ),
            (
                r#"{"type":"denied","reason":"metered"}"#,
                LanProbeOutcome::Metered,
            ),
        ] {
            let ProbeMessage::Denied { reason } = serde_json::from_str(message).unwrap() else {
                panic!("expected a denial message");
            };
            assert_eq!(LanProbeOutcome::from(reason), expected);
        }
    }

    #[test]
    fn classifies_intranet_and_public_ips_strictly() {
        for lan in [
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.42",
            "169.254.10.20",
            "127.0.0.1",
            "::1",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "::ffff:192.168.1.5",
        ] {
            let ip: IpAddr = lan.parse().unwrap();
            assert!(is_intranet_ip(ip), "{lan} must be classified as intranet");
        }

        for non_lan in [
            "1.1.1.1",
            "8.8.8.8",
            "100.64.0.1",      // CGNAT / WAN overlay VPN
            "100.100.100.100", // CGNAT
            "172.32.0.1",
            "203.0.113.5",
            "2606:4700:4700::1111",
            "::ffff:8.8.8.8",
        ] {
            let ip: IpAddr = non_lan.parse().unwrap();
            assert!(
                !is_intranet_ip(ip),
                "{non_lan} must NOT be classified as intranet"
            );
        }

        // Pair rules: dual-stack GUA+ULA and same-/64 IPv6 LAN pass; public WAN and CGNAT fail.
        assert!(is_intranet_pair(
            "240e:38a:1d01:701::1ed".parse().unwrap(),
            "fde7:8a83:fa1a:1::1ed".parse().unwrap(),
        ));
        assert!(is_intranet_pair(
            "240e:38a:1d01:701::1".parse().unwrap(),
            "240e:38a:1d01:701::2".parse().unwrap(),
        ));
        assert!(!is_intranet_pair(
            "240e:38a:1d01:701::1".parse().unwrap(),
            "2606:4700:4700::1111".parse().unwrap(),
        ));
        assert!(!is_intranet_pair(
            "100.64.0.1".parse().unwrap(),
            "192.168.1.5".parse().unwrap(),
        ));
        assert!(!is_intranet_pair(
            "203.0.113.1".parse().unwrap(),
            "203.0.113.2".parse().unwrap(),
        ));
    }
}
