//! Active ICE candidate-pair round-trip time lookup.

use std::time::{Duration, Instant};

use rtc::statistics::StatsSelector;
use webrtc::peer_connection::PeerConnection;

/// Measure the selected ICE candidate pair's current round-trip time.
///
/// Candidates accepted through SDP can be absent from the stats report, and
/// nominated pair stats can outlive a route change, so we read endpoints from
/// the selected transport pair first.
pub(super) async fn round_trip_time(pc: &dyn PeerConnection) -> Option<Duration> {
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
        })?;
    Duration::try_from_secs_f64(rtt_secs).ok()
}
