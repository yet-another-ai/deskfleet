//! Coalesce recovery requests before capture, without discarding a pending one.

use std::time::{Duration, Instant};

const MIN_REQUEST_INTERVAL: Duration = Duration::from_millis(300);

#[derive(Default)]
pub(super) struct KeyframeRequests {
    pending: bool,
    last_requested: Option<Instant>,
}

impl KeyframeRequests {
    pub(super) fn poll(&mut self, requested: bool, paused: bool, now: Instant) -> bool {
        self.pending |= requested;
        if !self.pending
            || paused
            || self
                .last_requested
                .is_some_and(|last| now.duration_since(last) < MIN_REQUEST_INTERVAL)
        {
            return false;
        }
        self.pending = false;
        self.last_requested = Some(now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_is_immediate_and_repeated_requests_coalesce_until_due() {
        let start = Instant::now();
        let mut requests = KeyframeRequests::default();
        assert!(requests.poll(true, false, start));
        for millis in [1, 20, 100, 299] {
            assert!(!requests.poll(true, false, start + Duration::from_millis(millis)));
        }
        assert!(requests.poll(false, false, start + MIN_REQUEST_INTERVAL));
        assert!(!requests.poll(false, false, start + MIN_REQUEST_INTERVAL * 2));
        // A fresh viewer or a recovery after the interval is served immediately.
        assert!(requests.poll(true, false, start + MIN_REQUEST_INTERVAL * 3));
    }

    #[test]
    fn backpressure_preserves_a_single_request_until_capture_can_resume() {
        let start = Instant::now();
        let mut requests = KeyframeRequests::default();
        assert!(!requests.poll(true, true, start));
        assert!(!requests.poll(false, true, start + Duration::from_secs(1)));
        assert!(requests.poll(false, false, start + Duration::from_secs(2)));
        assert!(!requests.poll(true, true, start + Duration::from_millis(2050)));
        assert!(requests.poll(false, false, start + Duration::from_secs(3)));
        assert!(!requests.poll(false, false, start + Duration::from_secs(4)));
    }
}
