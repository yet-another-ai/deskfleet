//! Seeded duplex UDP link; shaping includes RTP, RTCP, SCTP, DTLS and ICE.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashSet};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tokio::net::UdpSocket;

#[derive(Clone, Copy, serde::Serialize)]
pub(super) struct Shape {
    pub(super) bandwidth_bps: u64,
    pub(super) delay_ms: u64,
    pub(super) jitter_ms: u64,
    pub(super) loss_basis_points: u64,
    pub(super) queue_ms: u64,
    /// Seconds after traffic starts: high -> low -> high. No step during setup.
    pub(super) step: Option<(u64, u64, u64)>,
}

impl Shape {
    pub(super) fn rate(&self, elapsed: Duration) -> u64 {
        if let Some((down, up, low)) = self.step
            && (down..up).contains(&elapsed.as_secs())
        {
            return low;
        }
        self.bandwidth_bps
    }
}

#[derive(Clone, Default, serde::Serialize)]
pub(super) struct Totals {
    pub(super) offered_wire_bytes: u64,
    pub(super) forwarded_wire_bytes: u64,
    pub(super) queue_drops: u64,
    pub(super) random_drops: u64,
    pub(super) delayed_feedback: u64,
    /// Repeated (SSRC, timestamp, sequence) on encrypted RTP, including retries
    /// that are themselves dropped. This transport retransmits original RTP.
    pub(super) retransmitted_rtp_wire_bytes: u64,
}

pub(super) type Log = Arc<Mutex<Totals>>;

#[derive(Clone, Copy, serde::Serialize)]
pub(super) enum FeedbackDelay {
    None,
    /// Delay one report in 17 by 75 ms. This phase reproduced repeated cuts
    /// when an isolated late report closed the old 400 ms control window.
    Periodic,
    /// Add 75 ms to every feedback report after the first four seconds.
    Step,
}

fn random(seed: &mut u64) -> u64 {
    *seed ^= *seed << 13;
    *seed ^= *seed >> 7;
    *seed ^= *seed << 17;
    *seed
}

pub(super) async fn pipe(
    source: Arc<UdpSocket>,
    destination: Arc<UdpSocket>,
    started: Arc<OnceLock<Instant>>,
    shape: Shape,
    mut seed: u64,
    log: Log,
    feedback_delay: FeedbackDelay,
) {
    assert_ne!(seed, 0);
    let mut buffer = vec![0_u8; 65_535];
    let mut serialized_until = Instant::now();
    // Independent delay jitter can reorder packets after bandwidth serialization.
    let mut queued = BinaryHeap::<Reverse<(Instant, u64, Vec<u8>, bool)>>::new();
    let mut ordinal = 0_u64;
    let mut seen_rtp = HashSet::new();
    let mut feedback = 0_u64;
    loop {
        let now = Instant::now();
        while queued.peek().is_some_and(|Reverse((due, ..))| *due <= now) {
            let Reverse((_, _, bytes, measured)) = queued.pop().unwrap();
            destination.send(&bytes).await.unwrap();
            if measured {
                log.lock().forwarded_wire_bytes += bytes.len() as u64 + 28;
            }
        }
        let wake = queued
            .peek()
            .map_or(now + Duration::from_secs(1), |Reverse((due, ..))| *due);
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(wake.into()) => {},
            size = source.recv(&mut buffer) => {
                let size = size.unwrap();
                let now = Instant::now();
                let elapsed = started.get().map(|at| now.saturating_duration_since(*at));
                // IPv4 + UDP bytes are part of the constrained link, not goodput.
                let wire_bytes = size as u64 + 28;
                let rate = shape.rate(elapsed.unwrap_or_default());
                let serialized = Duration::from_secs_f64((wire_bytes * 8) as f64 / rate as f64);
                let end = serialized_until.max(now) + serialized;
                let overflow = end.saturating_duration_since(now) > Duration::from_millis(shape.queue_ms);
                let random_loss = elapsed.is_some() && random(&mut seed) % 10_000 < shape.loss_basis_points;
                if elapsed.is_some() {
                    let mut totals = log.lock();
                    totals.offered_wire_bytes += wire_bytes;
                    if size >= 12 && buffer[0] >> 6 == 2 && !(192..=223).contains(&buffer[1]) {
                        let key = (
                            u32::from_be_bytes(buffer[8..12].try_into().unwrap()),
                            u32::from_be_bytes(buffer[4..8].try_into().unwrap()),
                            u16::from_be_bytes([buffer[2], buffer[3]]),
                        );
                        if !seen_rtp.insert(key) { totals.retransmitted_rtp_wire_bytes += wire_bytes; }
                    }
                    if overflow { totals.queue_drops += 1; }
                    else if random_loss { totals.random_drops += 1; }
                }
                if overflow { continue; }
                // Random loss happens after occupying the bottleneck; tail drop does not.
                serialized_until = end;
                if random_loss { continue; }
                let jitter = if elapsed.is_some() { random(&mut seed) % (shape.jitter_ms * 2 + 1) } else { shape.jitter_ms };
                let mut delay = shape.delay_ms.saturating_add(jitter).saturating_sub(shape.jitter_ms);
                // SRTCP leaves the RTPFB header visible. Match FMT 15 (TWCC),
                // with or without padding, and leave input and ICE untouched.
                if let Some(elapsed) = elapsed
                    && size >= 4 && buffer[0] & 0xdf == 0x8f && buffer[1] == 205
                {
                    let delayed = match feedback_delay {
                        FeedbackDelay::None => false,
                        FeedbackDelay::Periodic => feedback % 17 == 12,
                        FeedbackDelay::Step => elapsed >= Duration::from_secs(4),
                    };
                    feedback += 1;
                    if delayed {
                        delay += 75;
                        log.lock().delayed_feedback += 1;
                    }
                }
                queued.push(Reverse((end + Duration::from_millis(delay), ordinal,
                    buffer[..size].to_vec(), elapsed.is_some())));
                ordinal += 1;
            }
        }
    }
}
