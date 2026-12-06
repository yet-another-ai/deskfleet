use std::time::{Duration, Instant};

/// Select whole vblanks on the duplicated output. A nominal 60 Hz request on
/// a 60000/1001 Hz display admits every refresh regardless of wake-up jitter.
pub(super) struct RefreshCadence {
    fps: f64,
    refresh_hz: f64,
    phase: f64,
    previous_tick: Option<Instant>,
    resume_at: Option<Instant>,
    measured_periods: Vec<Duration>,
}

impl RefreshCadence {
    pub(super) fn new(fps: f64, refresh_hz: f64) -> Self {
        // 30 fps on 60000/1001 Hz is smoother as one sample per two refreshes.
        // Recognize the NTSC rate family in either direction, allowing 2 ppm
        // for rounded settings such as 59.94. Other ratios retain their phase.
        let divisor = (refresh_hz / fps).round().max(1.0);
        let ratio = refresh_hz / (fps * divisor);
        let fps = if [1000.0 / 1001.0, 1001.0 / 1000.0]
            .into_iter()
            .any(|ntsc| (ratio - ntsc).abs() < 0.000_002)
        {
            refresh_hz / divisor
        } else {
            fps
        };
        Self {
            fps,
            refresh_hz,
            // Round to the nearest physical refresh when subsampling.
            phase: fps.min(refresh_hz) / 2.0,
            previous_tick: None,
            resume_at: None,
            measured_periods: Vec::new(),
        }
    }

    /// A fallback image filled a slot between vblanks. Anchor the cadence to
    /// the first physical refresh eligible to carry the next image.
    pub(super) fn resume_at(&mut self, earliest: Instant) {
        self.resume_at = Some(earliest);
    }

    pub(super) fn select(&mut self, tick: Instant) -> bool {
        let previous = self.previous_tick.replace(tick);
        if let Some(earliest) = self.resume_at {
            if tick < earliest {
                return false;
            }
            self.resume_at = None;
            self.phase = self.fps.min(self.refresh_hz) / 2.0;
            return true;
        }
        let Some(previous) = previous else {
            return true;
        };
        let elapsed = tick - previous;
        if self.refresh_hz <= 0.0 {
            // Virtual outputs can omit the mode rate from every API. Deliver
            // the first sample immediately, then measure real vblanks once.
            let Some(rate) = self.measure_rate(elapsed) else {
                return false;
            };
            let observed = self.measured_periods.len() as f64;
            *self = Self::new(self.fps, rate);
            self.previous_tick = Some(tick);
            self.phase += observed * self.fps.min(self.refresh_hz);
            let selected = self.phase >= self.refresh_hz;
            self.phase %= self.refresh_hz;
            return selected;
        }
        let step = self.fps.min(self.refresh_hz);
        // The worker can be encoding when one or more vblanks pass. Its
        // next successful wait only signals the latest edge. DXGI output
        // frame statistics require fullscreen ownership, so recover the
        // number of physical periods between these two observed edges.
        let intervals = (elapsed.as_secs_f64() * self.refresh_hz).round().max(1.0);
        let skipped = (intervals - 1.0) * step;
        if self.phase + skipped >= self.refresh_hz {
            // A selected refresh already passed (e.g. congestion paused
            // capture). Sample now and start a new phase; never burst.
            self.phase = step / 2.0;
            return true;
        }
        self.phase += skipped + step;
        if self.phase < self.refresh_hz {
            return false;
        }
        self.phase %= self.refresh_hz;
        true
    }

    fn measure_rate(&mut self, period: Duration) -> Option<f64> {
        if !period.is_zero() {
            self.measured_periods.push(period);
        }
        if self.measured_periods.len() < 8 {
            return None;
        }
        // Trim scheduler outliers, including the first encoder startup.
        self.measured_periods.sort_unstable();
        let samples = &self.measured_periods[2..6];
        let mean = samples.iter().map(Duration::as_secs_f64).sum::<f64>() / 4.0;
        let rate = mean.recip();
        let multiple = self.fps * (rate / self.fps).round().max(1.0);
        // Prefer the requested divisor when its period lies within the
        // observed jitter, instead of introducing a slow beat by rounding it.
        let aligned =
            (samples[0].as_secs_f64()..=samples[3].as_secs_f64()).contains(&multiple.recip());
        Some(if aligned { multiple } else { rate })
    }

    /// Reopen delivery one refresh ahead of the final collection interval.
    /// A coalesced update when resuming DXGI can be one refresh old.
    /// Preview streams collect these two intervals per output sample. Reserve the last
    /// quarter of the source period (at least DXGI's millisecond timeout
    /// quantum) to arm the real vertical blank wait.
    pub(super) fn collection_deadline(&self) -> Option<Instant> {
        let previous = self.previous_tick?;
        if self.refresh_hz <= 0.0 {
            return None;
        }
        let period = Duration::from_secs_f64(1.0 / self.refresh_hz);
        let collect = match self.resume_at {
            Some(earliest) => previous + 2 * period >= earliest,
            None => self.phase + 2.0 * self.fps >= self.refresh_hz,
        };
        if !collect {
            return None;
        }
        let guard = (period / 4).max(Duration::from_millis(1));
        Some(previous + period.saturating_sub(guard))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_5994hz_refresh_is_admitted_at_60fps_even_with_jitter() {
        let mut cadence = RefreshCadence::new(60.0, 60_000.0 / 1_001.0);
        let mut now = Instant::now();
        for i in 0..2_000 {
            now += Duration::from_millis(if i % 2 == 0 { 14 } else { 19 });
            assert!(cadence.select(now));
        }
    }

    #[test]
    fn lower_rates_select_the_nearest_whole_refresh() {
        let now = Instant::now();
        let mut cadence = RefreshCadence::new(60.0, 144.0);
        let mut preview = RefreshCadence::new(1.0, 144.0);
        let mut selected = Vec::new();
        for i in 0..1_440 {
            let tick = now + Duration::from_secs_f64(f64::from(i) / 144.0);
            if cadence.select(tick) {
                selected.push(i);
            }
            assert_eq!(preview.select(tick), i % 144 == 0);
            assert_eq!(preview.collection_deadline().is_some(), i % 144 >= 142);
        }
        assert_eq!(selected.len(), 600);
        assert_eq!(&selected[..6], &[0, 2, 5, 7, 10, 12]);
        assert!(
            selected
                .windows(2)
                .all(|pair| (2..=3).contains(&(pair[1] - pair[0])))
        );
    }

    #[test]
    fn nominal_half_rate_on_ntsc_modes_keeps_every_second_vblank() {
        let start = Instant::now();
        for (refresh_hz, fps) in [(60_000.0 / 1_001.0, 30.0), (119.88, 60.0)] {
            let mut cadence = RefreshCadence::new(fps, refresh_hz);
            for i in 0..20_000 {
                let tick = start + Duration::from_secs_f64(f64::from(i) / refresh_hz);
                assert_eq!(cadence.select(tick), i % 2 == 0);
            }
        }
    }

    #[test]
    fn unreported_modes_measure_real_edges_then_use_the_same_divisor() {
        let mut cadence = RefreshCadence::new(30.0, 0.0);
        let mut tick = Instant::now();
        assert!(cadence.select(tick));
        for i in 1..1_000 {
            tick += Duration::from_micros(if i % 2 == 0 { 16_400 } else { 16_950 });
            assert_eq!(cadence.select(tick), i >= 8 && i % 2 == 0);
            if i >= 8 {
                assert!(cadence.collection_deadline().is_some());
            }
        }
    }

    #[test]
    fn encoding_across_a_vblank_keeps_the_same_selected_refreshes() {
        let start = Instant::now();
        let mut uninterrupted = RefreshCadence::new(60.0, 144.0);
        let mut worker = RefreshCadence::new(60.0, 144.0);
        let mut available = start;
        let mut frames = 0;
        for i in 0..1_440 {
            let tick = start + Duration::from_secs_f64(f64::from(i) / 144.0);
            let wake = tick + Duration::from_micros(if i % 2 == 0 { 80 } else { 360 });
            let expected = uninterrupted.select(wake);
            let submitted = tick >= available && worker.select(wake);
            assert_eq!(submitted, expected, "unexpected sample at vblank {i}");
            if submitted {
                available = wake + Duration::from_millis(8);
                frames += 1;
            }
        }
        assert_eq!(frames, 600);
        let resumed = start + Duration::from_secs(37);
        assert!(worker.select(resumed));
        assert!(!worker.select(resumed + Duration::from_secs_f64(1.0 / 144.0)));
    }

    #[test]
    fn fallback_resumes_on_the_first_eligible_edge_then_every_second_refresh() {
        let start = Instant::now();
        let hz = 60_000.0 / 1_001.0;
        let edge = |i: u32| start + Duration::from_secs_f64(f64::from(i) / hz);
        let mut cadence = RefreshCadence::new(30.0, hz);
        assert!(cadence.select(edge(0)));
        assert!(!cadence.select(edge(1)));

        // A fallback just before edge 6 fills the slot through just before edge 8.
        let fallback = edge(6) - Duration::from_millis(2);
        cadence.resume_at(fallback + Duration::from_secs_f64(1.0 / 30.0));
        assert!(!cadence.select(edge(7)));
        assert!(cadence.collection_deadline().is_some());
        for i in 8..20 {
            assert_eq!(cadence.select(edge(i)), i % 2 == 0, "vblank {i}");
        }
    }
}
