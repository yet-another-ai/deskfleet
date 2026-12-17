//! Exercise the native DataChannel admission policy with real delayed SCTP ACKs.

use super::{Duration, Instant, Peer, Profile, Shape, run_with_traffic, timeout};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Traffic {
    Media,
    PointerOnly,
    MediaAndPointer,
}

#[derive(Default)]
pub(super) struct Motion {
    samples: Vec<Duration>,
    sent: usize,
    latest: usize,
    arrivals: Vec<Duration>,
    ages: Vec<Duration>,
}

#[derive(serde::Serialize)]
pub(super) struct Report {
    samples: usize,
    sent: usize,
    received: usize,
    hz: f64,
    age_p95_ms: f64,
    gap_p95_ms: f64,
    max_gap_ms: f64,
}

impl Motion {
    pub(super) async fn send(&mut self, viewer: &Peer, start: Instant, traffic: Traffic) {
        self.samples.push(start.elapsed());
        let sequence = self.samples.len();
        // Each tick replaces the previous unsent position. No synthetic action
        // may elicit an extra ACK during the pointer-only run.
        let sent = if traffic == Traffic::PointerOnly {
            // A typical 26-byte binary position. Only the sequence is needed
            // here, since the viewer tests cover the actual protobuf encoder.
            let mut data = vec![0; 26];
            data[..8].copy_from_slice(&(sequence as u64).to_le_bytes());
            viewer
                .send_desktop_update_data(false, data.into())
                .await
                .unwrap()
        } else {
            let json = serde_json::json!({
                "type":"pointerMove", "epoch":0, "sequence":sequence,
                "x": sequence as f64 / 500., "y":0.25
            });
            viewer
                .send_desktop_update(false, &json.to_string())
                .await
                .unwrap()
        };
        self.sent += usize::from(sent);
    }

    pub(super) fn receive(&mut self, bytes: &[u8], is_string: bool, elapsed: Duration) {
        let sequence = if is_string {
            serde_json::from_slice::<serde_json::Value>(bytes).unwrap()["sequence"]
                .as_u64()
                .unwrap()
        } else {
            u64::from_le_bytes(bytes[..8].try_into().unwrap())
        } as usize;
        if sequence > self.latest {
            self.latest = sequence;
            self.arrivals.push(elapsed);
            self.ages.push(elapsed - self.samples[sequence - 1]);
        }
    }

    pub(super) fn report(self, seconds: u64) -> Report {
        let p95 = |mut values: Vec<Duration>| {
            values.sort_unstable();
            values[(values.len() * 95).div_ceil(100) - 1].as_secs_f64() * 1000.
        };
        assert!(self.arrivals.len() > 1, "pointer stopped moving");
        let gaps = self
            .arrivals
            .windows(2)
            .map(|pair| pair[1] - pair[0])
            .collect::<Vec<_>>();
        Report {
            samples: self.samples.len(),
            sent: self.sent,
            received: self.arrivals.len(),
            hz: self.arrivals.len() as f64 / seconds as f64,
            age_p95_ms: p95(self.ages),
            max_gap_ms: gaps.iter().max().unwrap().as_secs_f64() * 1000.,
            gap_p95_ms: p95(gaps),
        }
    }
}

const LINK: Shape = Shape {
    bandwidth_bps: 512_000,
    delay_ms: 50,
    jitter_ms: 0,
    loss_basis_points: 0,
    queue_ms: 150,
    step: None,
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pointer_window_keeps_moving_without_other_traffic_to_trigger_acks() {
    let profile = Profile {
        name: "pointer-only-100ms-rtt",
        seconds: 3,
        shape: LINK,
    };
    let report = timeout(
        Duration::from_secs(30),
        run_with_traffic(profile, Traffic::PointerOnly),
    )
    .await
    .unwrap();
    eprintln!(
        "weak_network_matrix {}",
        serde_json::to_string(&report).unwrap()
    );
    let motion = report.pointer.unwrap();
    assert!(
        motion.received * 2 > motion.samples,
        "pointer stopped to wait for each ACK"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "six seconds of concurrent media, reliable input and 60 Hz motion"]
async fn pointer_window_with_mixed_traffic() {
    let profile = Profile {
        name: "pointer-media-100ms-rtt-1pct",
        seconds: 6,
        shape: Shape {
            jitter_ms: 5,
            loss_basis_points: 100,
            ..LINK
        },
    };
    let report = timeout(
        Duration::from_secs(30),
        run_with_traffic(profile, Traffic::MediaAndPointer),
    )
    .await
    .unwrap();
    super::assert_delivery(&report);
    // At 512 kb/s an oversized startup probe can leave input responsive
    // while video stalls for over a second after the first picture.
    assert!(
        report.longest_complete_access_unit_gap_ms < 750,
        "video stalled under concurrent input"
    );
    let motion = report.pointer.unwrap();
    assert!(motion.received * 3 > motion.samples);
}
