//! Active ICE candidate-pair round-trip time lookup.

use std::time::{Duration, Instant};

use rtc::statistics::StatsSelector;
use webrtc::peer_connection::{PeerConnection, RTCStatsReportEntry};

/// Measure the selected ICE candidate pair's current round-trip time.
///
/// Nominated pairs can outlive a route change. Follow the transport's selected
/// pair in the same snapshot, since stats and ICE use different candidate IDs.
pub(super) async fn round_trip_time(pc: &dyn PeerConnection) -> Option<Duration> {
    let report = pc.get_stats(Instant::now(), StatsSelector::None).await;
    let pair_id = report.transport()?.selected_candidate_pair_id.as_deref()?;
    let RTCStatsReportEntry::IceCandidatePair(pair) = report.get(pair_id)? else {
        return None;
    };
    if pair.responses_received? == 0 {
        return None;
    }
    let rtt_secs = pair.current_round_trip_time.filter(|rtt| *rtt > 0.0)?;
    Duration::try_from_secs_f64(rtt_secs).ok()
}
