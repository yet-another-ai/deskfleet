//! Bounded packet recovery and PLI timing, independent of UI and platform decoders.

use std::time::{Duration, Instant};

pub(crate) const INITIAL_WINDOW: Duration = Duration::from_millis(150);

pub(crate) struct Timing {
    pub(crate) window: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            window: INITIAL_WINDOW,
        }
    }
}

impl Timing {
    pub(crate) fn update(&mut self, rtt: Option<Duration>, jitter_ms: f32) {
        let jitter = if jitter_ms.is_finite() {
            jitter_ms.max(0.) as f64
        } else {
            0.
        };
        let base = rtt.unwrap_or(INITIAL_WINDOW).as_secs_f64() * 1000.;
        let target = Duration::from_millis((base + jitter * 4. + 20.).clamp(20., 500.) as u64);
        // Grow immediately on congestion; shrink slowly to avoid late-packet churn.
        self.window = target.max(self.window.saturating_sub(Duration::from_millis(10)));
    }

    fn retry(&self) -> Duration {
        (self.window * 2).clamp(Duration::from_millis(250), Duration::from_secs(1))
    }
}

#[derive(Default)]
pub(crate) struct Recovery {
    first_packet: Option<Instant>,
    pending: Option<Instant>,
    next_request: Option<Instant>,
    decoded: u64,
    pub(crate) attempts: u32,
}

impl Recovery {
    pub(crate) fn packet(&mut self, now: Instant) {
        self.first_packet.get_or_insert(now);
    }

    pub(crate) fn request(&mut self, now: Instant) {
        self.pending.get_or_insert(now);
    }

    /// Decoding progress invalidates requests queued for an earlier picture.
    pub(crate) fn decoded(&mut self, total: u64, now: Instant) -> Option<Duration> {
        if total <= self.decoded {
            return None;
        }
        self.decoded = total;
        self.next_request = None;
        let recovered = self
            .pending
            .take()
            .map(|since| now.saturating_duration_since(since));
        self.attempts = 0;
        recovered
    }

    pub(crate) fn due(&mut self, now: Instant, timing: &Timing) -> bool {
        if self.pending.is_none() || self.next_request.is_some_and(|next| now < next) {
            return false;
        }
        let Some(first) = self.first_packet else {
            return false;
        };
        // The initial keyframe is already in flight. Let its fragments/retransmissions
        // finish before asking the sender to start another large picture.
        let startup = timing.retry().max(Duration::from_millis(700));
        if self.decoded == 0 && now.saturating_duration_since(first) < startup {
            return false;
        }
        let backoff = 1_u32 << self.attempts.min(3);
        self.next_request = Some(now + (timing.retry() * backoff).min(Duration::from_secs(2)));
        self.attempts = self.attempts.saturating_add(1);
        true
    }
}

#[derive(Default)]
pub(crate) struct Health {
    last_packet: Option<Instant>,
    pending_media: Option<Instant>,
    decoded: u64,
    frozen: bool,
    pub(crate) freezes: u64,
    pub(crate) recoveries: u64,
}

impl Health {
    pub(crate) fn packet(&mut self, now: Instant) {
        self.last_packet = Some(now);
        self.pending_media.get_or_insert(now);
    }

    /// A freeze requires incoming media, so a static desktop is not counted as a
    /// decoder failure. Silent periods are still reported separately in telemetry.
    pub(crate) fn sample(
        &mut self,
        now: Instant,
        decoded: u64,
    ) -> Option<(&'static str, Duration)> {
        if decoded > self.decoded {
            let idle = self
                .pending_media
                .take()
                .map_or(Duration::ZERO, |at| now.saturating_duration_since(at));
            self.decoded = decoded;
            if std::mem::take(&mut self.frozen) {
                self.recoveries += 1;
                return Some(("recovered", idle));
            }
        } else if decoded > 0
            && !self.frozen
            && self
                .pending_media
                .is_some_and(|at| now.saturating_duration_since(at) >= Duration::from_secs(1))
        {
            self.frozen = true;
            self.freezes += 1;
            return Some((
                "frozen",
                now.saturating_duration_since(
                    self.pending_media.expect("pending media checked above"),
                ),
            ));
        }
        None
    }

    pub(crate) fn media_idle(&self, now: Instant) -> Option<Duration> {
        self.last_packet.map(|at| now.saturating_duration_since(at))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_budget_grows_for_a_round_trip_and_jitter_then_decays_slowly() {
        let mut timing = Timing::default();
        timing.update(Some(Duration::from_millis(120)), 30.);
        assert_eq!(timing.window, Duration::from_millis(260));
        timing.update(Some(Duration::from_millis(2)), 0.);
        assert_eq!(timing.window, Duration::from_millis(250));
        timing.update(Some(Duration::from_secs(10)), f32::INFINITY);
        assert_eq!(timing.window, Duration::from_millis(500));
    }

    #[test]
    fn startup_waits_for_the_in_flight_picture_and_lost_plis_retry_without_more_packets() {
        let now = Instant::now();
        let timing = Timing::default();
        let mut recovery = Recovery::default();
        recovery.packet(now);
        recovery.request(now);
        assert!(!recovery.due(now + Duration::from_millis(699), &timing));
        let first = now + Duration::from_millis(700);
        assert!(recovery.due(first, &timing));
        for millis in 1..300 {
            recovery.request(first + Duration::from_millis(millis));
            assert!(!recovery.due(first + Duration::from_millis(millis), &timing));
        }
        assert!(recovery.due(first + Duration::from_millis(300), &timing));
        assert!(!recovery.due(first + Duration::from_millis(899), &timing));
        assert!(recovery.due(first + Duration::from_millis(900), &timing));
        assert!(
            recovery
                .decoded(1, first + Duration::from_secs(1))
                .is_some()
        );
        assert!(!recovery.due(first + Duration::from_secs(5), &timing));
        recovery.request(first + Duration::from_secs(6));
        assert!(recovery.due(first + Duration::from_secs(6), &timing));
    }

    #[test]
    fn static_desktop_is_not_a_freeze_but_incoming_undecodable_media_is() {
        let now = Instant::now();
        let mut health = Health::default();
        assert_eq!(health.sample(now, 1), None);
        assert_eq!(health.sample(now + Duration::from_secs(30), 1), None);
        health.packet(now + Duration::from_secs(31));
        assert_eq!(health.sample(now + Duration::from_secs(31), 1), None);
        assert_eq!(
            health.sample(now + Duration::from_secs(32), 1).unwrap().0,
            "frozen"
        );
        assert_eq!(
            health.sample(now + Duration::from_secs(33), 2).unwrap().0,
            "recovered"
        );
        assert_eq!((health.freezes, health.recoveries), (1, 1));
        assert_eq!(
            health.media_idle(now + Duration::from_secs(33)),
            Some(Duration::from_secs(2))
        );
    }
}
