//! Bound GCC's response to a transient overuse state. Probe with useful media
//! only: an idle screen must never build a large send allowance from silence.

use std::time::{Duration, Instant};

use rtc::interceptor::PacketReport;

const WINDOW: Duration = Duration::from_millis(400);
const STALE: Duration = Duration::from_secs(2);
pub(super) const FLOOR: f64 = 100_000.0;
pub(super) const CEILING: f64 = 100_000_000.0;

#[derive(Default)]
struct Window {
    start: Option<Instant>,
    min_age: Option<Duration>,
    received: usize,
    lost: usize,
    reordered: usize,
    bytes: usize,
}

pub(super) struct Recovery {
    batch: Window,
    baseline: Option<Duration>,
    target: f64,
    last_report: Option<Instant>,
    hold: u8,
    delayed_windows: u8,
    reorder_hold: u8,
}

impl Recovery {
    pub(super) fn new(target: f64) -> Self {
        Self {
            batch: Window::default(),
            baseline: None,
            last_report: None,
            target,
            hold: 0,
            delayed_windows: 0,
            reorder_hold: 0,
        }
    }

    pub(super) fn target(&self) -> f64 {
        self.target
    }

    pub(super) fn observe(
        &mut self,
        now: Instant,
        reports: &[PacketReport],
        gcc: f64,
    ) -> Option<Duration> {
        if reports.is_empty() {
            return None;
        }
        if self
            .last_report
            .replace(now)
            .is_some_and(|last| now.saturating_duration_since(last) > STALE)
        {
            self.batch = Window::default();
            self.baseline = None;
            self.delayed_windows = 0;
            self.reorder_hold = 0;
            self.target = self.target.min(f64::from(super::INITIAL_BITRATE_BPS));
        }
        let batch = &mut self.batch;
        let elapsed = now.saturating_duration_since(*batch.start.get_or_insert(now));
        // A narrow uplink can fill its entire queue before the first full
        // window. Compare send/arrival spacing on the same TWCC feedback
        // batch so offset between endpoint clocks cancels out.
        if self.baseline.is_none()
            && let Some(capacity) = startup_bottleneck(reports)
        {
            self.target = self.target.min((capacity * 0.9).max(FLOOR));
            self.hold = 2;
        }
        let mut arrival = None;
        for packet in reports {
            if !packet.arrived {
                batch.lost += 1;
                continue;
            }
            if let Some(time) = packet.arrival
                && arrival.replace(time).is_some_and(|last| time < last)
            {
                batch.reordered += 1;
            }
            let age = now.saturating_duration_since(packet.departure);
            batch.min_age = Some(batch.min_age.map_or(age, |prev| prev.min(age)));
            batch.received += 1;
            batch.bytes += packet.size;
        }
        if elapsed < WINDOW {
            return None;
        }
        let batch = std::mem::take(batch);
        self.batch.start = Some(now);
        let age = batch.min_age.unwrap_or(STALE);
        // Feedback age includes the receiver's reporting timer. The minimum
        // suppresses that timer's phase; excess over the path minimum detects
        // sustained queue growth without synchronising endpoint clocks.
        let baseline = self.baseline.map_or(age, |best| best.min(age));
        if batch.received > 0 {
            self.baseline = Some(baseline);
        }
        let latest = reports
            .iter()
            .filter(|packet| packet.arrived)
            .map(|packet| now.saturating_duration_since(packet.departure))
            .min();
        let mut queue = age.saturating_sub(baseline);
        if queue > Duration::from_millis(45) && batch.lost == 0 {
            self.delayed_windows += 1;
            // A path change can permanently raise the propagation delay.
            // Re-learn it after consecutive loss-free backoff windows.
            if self.delayed_windows >= 5 {
                self.baseline = Some(age);
                self.delayed_windows = 0;
                queue = Duration::ZERO;
            }
        } else {
            self.delayed_windows = 0;
        }
        if let Some(latest) = latest
            && latest > age + Duration::from_millis(60)
        {
            queue = latest.saturating_sub(baseline);
        }
        let loss = batch.lost as f64 / (batch.lost + batch.received) as f64;
        let delivered = batch.bytes as f64 * 8.0 / elapsed.as_secs_f64();
        let previous = self.target;
        // TWCC reports gaps before late arrivals can fill them. A little
        // independent jitter can look like loss in almost every window. Seek
        // corroborating delay or GCC pressure before repeated large cuts.
        self.reorder_hold = if batch.reordered >= 2 {
            3
        } else {
            self.reorder_hold.saturating_sub(1)
        };
        let reordering = self.reorder_hold > 0 && queue < Duration::from_millis(30);
        let confirmed_loss = if reordering {
            loss >= 0.20
        } else {
            loss >= 0.15 || (loss >= 0.08 && (gcc < previous || queue > Duration::from_millis(25)))
        };
        let pressure = queue > Duration::from_millis(45) || (batch.lost >= 3 && confirmed_loss);
        // Count UDP/IP and SRTP overhead toward utilization. Otherwise the
        // small payload left after reserving audio can never probe off the floor.
        let utilized = delivered + batch.received as f64 * 40.0 * 8.0 / elapsed.as_secs_f64();
        let busy = batch.received >= 5 && utilized >= previous * 0.55;
        let healthy = age < STALE
            && ((reordering && loss < 0.18)
                || (queue < Duration::from_millis(25)
                    && (loss < 0.035 || batch.lost <= 1 || (loss < 0.12 && gcc > previous))));
        let next = if pressure {
            self.hold = 2;
            // A bandwidth cliff can be much larger than one GCC step. Use
            // delivery to drain the queue, but discount sparse windows less.
            let scale = if busy { 0.82 } else { 0.70 };
            (delivered * 0.90)
                .min(previous * scale)
                .max(previous * 0.35)
        } else if healthy && busy && self.hold == 0 {
            let growth = if reordering {
                1.25
            } else if loss >= 0.035 {
                1.10
            } else if age <= Duration::from_millis(15) {
                2.0
            } else {
                1.45
            };
            (previous * growth).min(utilized * 1.65).max(previous)
        } else {
            self.hold = self.hold.saturating_sub(1);
            // Respect incipient overuse without following a stale delay
            // detector all the way to the floor on an idle or healthy link.
            if !healthy && busy {
                gcc.clamp(previous * 0.85, previous)
            } else {
                previous
            }
        };
        self.target = next.clamp(FLOOR, CEILING);
        tracing::debug!(
            feedback_age_ms = age.as_millis(),
            reordered = batch.reordered,
            queue_ms = queue.as_millis(),
            loss,
            delivered_bps = delivered,
            gcc_bps = gcc,
            target_bps = self.target,
            probing = self.target > previous,
            pressure,
            "desktop transport feedback"
        );
        self.baseline
    }
}

fn startup_bottleneck(reports: &[PacketReport]) -> Option<f64> {
    let mut received = reports.iter().filter(|p| p.arrived && p.arrival.is_some());
    let first = received.next()?;
    let mut bytes = 0;
    let mut count = 0;
    let mut last = first;
    for packet in received {
        last = packet;
        count += 1;
        bytes += packet.size;
    }
    let sent = last.departure.checked_duration_since(first.departure)?;
    let arrived = last.arrival?.checked_sub(first.arrival?)?;
    if count < 4 || sent < Duration::from_millis(30) || arrived < sent + Duration::from_millis(20) {
        return None;
    }
    Some(bytes as f64 * 8.0 / arrived.as_secs_f64())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(controller: &mut Recovery, now: Instant, age: u64, rate: f64, lost: usize) {
        let packets: Vec<_> = (0..50)
            .map(|id| PacketReport {
                ssrc: 1,
                id,
                rtp_sequence_number: id as u16,
                is_twcc: true,
                twcc_sequence_number: id as u16,
                size: (rate * WINDOW.as_secs_f64() / 400.0) as usize,
                arrived: id >= lost as u64,
                departure: now - Duration::from_millis(age),
                arrival: None,
                ecn: Default::default(),
            })
            .collect();
        controller.batch.start = Some(now - WINDOW);
        controller.observe(now, &packets, FLOOR);
    }

    #[test]
    fn early_feedback_slows_the_initial_keyframe_before_the_window_fills() {
        let mut policy = Recovery::new(1_500_000.0);
        let now = Instant::now();
        let reports: Vec<_> = (0..6)
            .map(|id| PacketReport {
                ssrc: 1,
                id,
                rtp_sequence_number: id as u16,
                is_twcc: true,
                twcc_sequence_number: id as u16,
                size: 1200,
                arrived: true,
                departure: now - Duration::from_millis(170 - id * 12),
                arrival: Some(Duration::from_millis(10000 + id * 20)),
                ecn: Default::default(),
            })
            .collect();
        policy.observe(now, &reports, 1_500_000.0);
        assert_eq!(policy.target(), 432_000.0);
    }

    #[test]
    fn stale_overuse_cannot_pin_an_active_stream_after_the_queue_drains() {
        let mut policy = Recovery::new(8_000_000.0);
        let start = Instant::now();
        window(&mut policy, start, 80, 8_000_000.0, 0);
        for i in 1..=4 {
            window(&mut policy, start + WINDOW * i, 170, 1_800_000.0, 4);
        }
        assert!(policy.target() < 2_000_000.0);
        for i in 5..=16 {
            let delivered = policy.target() * 0.9;
            window(&mut policy, start + WINDOW * i, 80, delivered, 0);
        }
        assert!(policy.target() > 6_000_000.0);
    }

    #[test]
    fn out_of_order_feedback_without_queue_growth_does_not_trigger_repeated_cuts() {
        let mut policy = Recovery::new(1_000_000.0);
        let now = Instant::now();
        let reports: Vec<_> = (0..50)
            .map(|id| PacketReport {
                ssrc: 1,
                id,
                rtp_sequence_number: id as u16,
                is_twcc: true,
                twcc_sequence_number: id as u16,
                size: 1000,
                arrived: id % 10 != 0,
                departure: now - Duration::from_millis(80),
                arrival: Some(Duration::from_millis((id ^ 1) * 8)),
                ecn: Default::default(),
            })
            .collect();
        policy.batch.start = Some(now - WINDOW);
        policy.observe(now, &reports, FLOOR);
        assert!(policy.target() > 1_000_000.0);
    }

    #[test]
    fn small_packets_can_probe_off_the_floor_but_audio_alone_cannot() {
        let mut policy = Recovery::new(FLOOR);
        let now = Instant::now();
        window(&mut policy, now, 150, 12_000.0, 0);
        assert_eq!(policy.target(), FLOOR);
        window(&mut policy, now + WINDOW, 150, 46_000.0, 1);
        assert!(policy.target() > FLOOR);
    }

    #[test]
    fn no_probe_on_sparse_feedback_or_loss_and_no_burst_after_idle() {
        let mut policy = Recovery::new(5_000_000.0);
        let start = Instant::now();
        window(&mut policy, start, 100, 120_000.0, 0);
        assert_eq!(policy.target(), 5_000_000.0);
        window(&mut policy, start + WINDOW, 100, 5_000_000.0, 5);
        assert!(policy.target() < 5_000_000.0);
        window(&mut policy, start + STALE * 2, 100, 5_000_000.0, 0);
        assert_eq!(
            policy.target(),
            f64::from(super::super::INITIAL_BITRATE_BPS)
        );
    }
}
