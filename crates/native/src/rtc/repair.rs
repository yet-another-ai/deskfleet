//! Admission for same-SSRC NACK responses, before they enter the video FIFO.

use std::time::{Duration, Instant};

const HISTORY: usize = 1024;
const MTU: usize = 1500;

/// A peer has a single video stream. Store release times, never packet copies.
/// Credit is earned by original video only, one byte per eight sent, with a
/// small burst allowance so a long clean period cannot fund a retransmit storm.
pub(super) struct Repairs {
    history: Box<[Option<(u16, Instant)>]>,
    credit: usize,
    originals: usize,
    retried: usize,
    rejected: usize,
    last_log: Option<Instant>,
}

impl Default for Repairs {
    fn default() -> Self {
        Self {
            history: vec![None; HISTORY].into_boxed_slice(),
            credit: MTU,
            originals: 0,
            retried: 0,
            rejected: 0,
            last_log: None,
        }
    }
}

impl Repairs {
    pub(super) fn released(&mut self, seq: u16, now: Instant, bytes: usize) {
        self.history[usize::from(seq) % HISTORY] = Some((seq, now));
        self.credit = (self.credit + bytes / 8).min(4 * MTU);
        self.originals += bytes;
    }

    pub(super) fn admit(
        &mut self,
        seq: u16,
        now: Instant,
        bytes: usize,
        queued: Duration,
        feedback_rtt: Option<Duration>,
        keyframe: Option<Instant>,
    ) -> bool {
        // A NACK costs about one RTT from the original departure. Leave room
        // for gap detection and scheduling, but never a second round trip.
        let deadline = (feedback_rtt.unwrap_or(Duration::from_millis(180))
            + Duration::from_millis(60))
        .min(Duration::from_millis(500));
        let slot = &mut self.history[usize::from(seq) % HISTORY];
        if self.credit < bytes
            || !slot.is_some_and(|(original, at)| {
                original == seq
                    && keyframe.is_none_or(|cut| at >= cut)
                    && now.saturating_duration_since(at) + queued <= deadline
            })
        {
            self.rejected += 1;
            return false;
        }
        *slot = None;
        self.credit -= bytes;
        self.retried += bytes;
        true
    }

    pub(super) fn report(&mut self, now: Instant, pending_bytes: usize, pacing_bps: f64) {
        if now.saturating_duration_since(*self.last_log.get_or_insert(now)) < Duration::from_secs(1)
        {
            return;
        }
        tracing::debug!(
            video_bytes = self.originals,
            retransmit_bytes = self.retried,
            rejected_repairs = self.rejected,
            pending_bytes,
            pacing_bps,
            queue_ms = pending_bytes as f64 * 8000.0 / pacing_bps,
            "desktop video pacer"
        );
        self.originals = 0;
        self.retried = 0;
        self.rejected = 0;
        self.last_log = Some(now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_recent_departures_from_the_current_reference_chain_are_eligible_once() {
        let mut retries = Repairs::default();
        let start = Instant::now();
        let rtt = Duration::from_millis(80);
        let now = start + rtt;
        for seq in [65535, 0, 1, 2] {
            retries.released(seq, start, 1000);
        }
        let accept = |retries: &mut Repairs, seq, queue, key| {
            retries.admit(seq, now, 500, queue, Some(rtt), key)
        };
        assert!(accept(&mut retries, 65535, Duration::ZERO, None));
        assert!(!accept(&mut retries, 65535, Duration::ZERO, None));
        assert!(!accept(&mut retries, 0, rtt, None));
        assert!(!accept(&mut retries, 1, Duration::ZERO, Some(now)));
        retries.released(1026, now, 1000);
        assert!(!accept(&mut retries, 2, Duration::ZERO, None));
        assert!(accept(&mut retries, 1026, Duration::ZERO, Some(now)));
    }

    #[test]
    fn feedback_cannot_spend_idle_time_or_repair_bytes_as_credit() {
        let mut retries = Repairs::default();
        let now = Instant::now();
        for seq in 0..16 {
            retries.released(seq, now, MTU);
        }
        let admitted = (0..16)
            .filter(|&seq| retries.admit(seq, now, MTU, Duration::ZERO, None, None))
            .count();
        assert_eq!(admitted, 2); // one initial MTU plus 16 rounded-down credits
    }
}
