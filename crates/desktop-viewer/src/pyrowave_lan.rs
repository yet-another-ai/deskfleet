use std::sync::Arc;
use std::time::Duration;

use deskfleet_native::rtc::{self, LanProbeOutcome, Peer, VideoCodec};
use serde_json::json;
use tokio::sync::watch;

use crate::{protocol, stream_stats};

// An explicit path rejection happens before probe bytes are sent. All other
// outcomes end discovery on this peer, including timeouts with data in flight.
async fn probe_at_startup<F: Future<Output = rtc::Result<LanProbeOutcome>>>(
    delays: &[Duration],
    mut probe: impl FnMut() -> F,
) -> rtc::Result<LanProbeOutcome> {
    for &delay in delays {
        tokio::time::sleep(delay).await;
        match probe().await? {
            LanProbeOutcome::PathNotReady => continue,
            result => return Ok(result),
        }
    }
    Ok(LanProbeOutcome::PathNotReady)
}

/// Continuously enforce the strict "high-bandwidth intranet only" gate for PyroWave.
///
/// - On an eligible standard codec peer: once connected and video
///   is flowing, verify direct LAN (`host`↔`host` private IP, RTT ≤ 10 ms) and
///   unmetered network, then run a short active bandwidth probe; upgrade to
///   PyroWave if and only if measured throughput >= `pyrowave_min_bandwidth_bps()`.
/// - On an active PyroWave peer: monitor direct LAN, metered status, and packet
///   loss/jitter every second; downgrade immediately if the path leaves LAN or
///   suffers sustained congestion below `pyrowave_downgrade_bandwidth_bps()`.
pub(crate) async fn monitor(
    peer: Arc<Peer>,
    codec: VideoCodec,
    probe_delay_ms: u32,
    mut connected: watch::Receiver<bool>,
    mut video_ready: watch::Receiver<bool>,
    mut shutdown: watch::Receiver<bool>,
) {
    let probe_after =
        tokio::time::Instant::now() + Duration::from_millis(u64::from(probe_delay_ms));
    // Wait until the peer is connected.
    while !*connected.borrow() {
        tokio::select! {
            biased;
            _ = shutdown.changed() => return,
            changed = connected.changed() => if changed.is_err() { return; },
        }
    }

    if codec != VideoCodec::PyroWave {
        // Wait for the first frame so probing never delays initial rendering.
        while !*video_ready.borrow() {
            tokio::select! {
                biased;
                _ = shutdown.changed() => return,
                changed = video_ready.changed() => if changed.is_err() { return; },
            }
        }
        let startup_delays = [
            probe_after
                .saturating_duration_since(tokio::time::Instant::now())
                .max(Duration::from_millis(300)),
            Duration::from_secs(1),
            Duration::from_secs(2),
            Duration::from_secs(4),
        ];
        let result = tokio::select! {
            biased;
            _ = shutdown.changed() => return,
            result = probe_at_startup(&startup_delays, || async {
                if !*connected.borrow() {
                    return Ok(LanProbeOutcome::PathNotReady);
                }
                peer.probe_lan_bandwidth().await
            }) => result,
        };
        let min_bps = rtc::pyrowave_min_bandwidth_bps();
        match result {
            Ok(LanProbeOutcome::Measured(measured_bps)) => {
                let still_lan = peer.lan_path_status().await.is_direct_lan
                    && !deskfleet_native::network_cost::is_network_metered().await;
                tracing::info!(
                    measured_mbps = measured_bps as f64 / 1e6,
                    threshold_mbps = min_bps as f64 / 1e6,
                    still_lan,
                    "completed LAN bandwidth probe for PyroWave"
                );
                if still_lan && measured_bps >= min_bps {
                    let _ = protocol::emit(json!({
                        "type": "codecUpgrade",
                        "codec": "pyrowave",
                        "bandwidthBps": measured_bps,
                    }));
                }
            }
            Ok(outcome) => {
                tracing::debug!(
                    ?outcome,
                    "skipping PyroWave upgrade after LAN bandwidth check"
                );
            }
            Err(error) => {
                tracing::debug!(%error, "LAN bandwidth probe failed");
            }
        }
        return;
    }

    // Active PyroWave session: enforce strict LAN + high-bandwidth invariant continuously.
    tokio::select! {
        biased;
        _ = shutdown.changed() => return,
        _ = tokio::time::sleep(Duration::from_millis(500)) => {}
    }

    let stats_rx = stream_stats::subscribe();
    let downgrade_bps = deskfleet_native::rtc::pyrowave_downgrade_bandwidth_bps();
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.tick().await;
    let mut warmup_secs = 0u32;
    let mut degraded_streak = 0u32;

    loop {
        tokio::select! {
            biased;
            _ = shutdown.changed() => return,
            _ = tick.tick() => {}
        }
        if !*connected.borrow() {
            continue;
        }
        let lan = peer.lan_path_status().await;
        let metered = deskfleet_native::network_cost::is_network_metered().await;
        if !lan.is_direct_lan || metered {
            let reason = if metered { "metered" } else { "not_lan" };
            tracing::info!(
                reason,
                rtt_ms = lan.rtt_ms,
                "downgrading from PyroWave: path is no longer direct LAN"
            );
            let _ = protocol::emit(json!({"type": "codecDowngrade", "reason": reason}));
            return;
        }

        warmup_secs = warmup_secs.saturating_add(1);
        if warmup_secs < 3 {
            continue;
        }
        let stats = stats_rx.borrow().clone();
        if stats.live && stats.fps >= 3.0 && (stats.packet_loss >= 0.05 || stats.jitter_ms >= 60.0)
        {
            degraded_streak += 1;
        } else {
            degraded_streak = 0;
        }
        if degraded_streak >= 3 {
            let low_bw = match peer.probe_lan_bandwidth().await {
                Ok(LanProbeOutcome::Measured(bps)) => bps < downgrade_bps,
                _ => stats.packet_loss >= 0.08,
            };
            if low_bw || stats.packet_loss >= 0.08 {
                tracing::info!(
                    packet_loss = stats.packet_loss,
                    jitter_ms = stats.jitter_ms,
                    "downgrading from PyroWave due to sustained LAN congestion"
                );
                let _ =
                    protocol::emit(json!({"type": "codecDowngrade", "reason": "low_bandwidth"}));
                return;
            }
            degraded_streak = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn startup_retries_an_unsettled_path_until_a_peer_decision_or_the_attempt_limit() {
        use LanProbeOutcome::{Measured, Metered, PathNotReady, Unavailable};
        let delays = [Duration::ZERO; 3];
        for (results, expected) in [
            (
                vec![PathNotReady, Measured(500_000_000)],
                Measured(500_000_000),
            ),
            (vec![Measured(100_000_000)], Measured(100_000_000)),
            (vec![Metered], Metered),
            (vec![Unavailable], Unavailable),
            (vec![PathNotReady, PathNotReady, PathNotReady], PathNotReady),
        ] {
            let mut results = results.into_iter();
            let outcome = probe_at_startup(&delays, || {
                let result = results.next().expect("unexpected repeated bandwidth probe");
                std::future::ready(Ok(result))
            })
            .await
            .unwrap();
            assert_eq!(outcome, expected);
            assert!(results.next().is_none());
        }
    }
}
