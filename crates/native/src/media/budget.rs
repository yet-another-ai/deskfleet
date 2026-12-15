//! Divide a peer's transport estimate before assigning encoder payload targets.

use crate::rtc::PYROWAVE_INITIAL_BITRATE_BPS;

/// Opus still has useful speech quality at this rate; good paths retain the
/// existing stereo system-audio target.
pub(super) const MIN_AUDIO_BITRATE_BPS: u32 = 16_000;
const MAX_AUDIO_BITRATE_BPS: u32 = 128_000;
const CONTROL_RESERVE_BPS: u32 = 4_000;
// Fifty 20 ms packets per second, allowing 60 bytes per packet for transport
// headers. The proportional margin also leaves room for video overhead/recovery.
const AUDIO_OVERHEAD_BPS: u32 = 50 * 60 * 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(any(windows, test), derive(serde::Serialize, serde::Deserialize))]
pub(crate) struct CaptureBudget {
    pub video_bps: u32,
    /// None when this source has no viewers receiving audio. Its capture can
    /// remain open so toggling audio does not recreate the shared stream.
    pub audio_bps: Option<u32>,
}

impl CaptureBudget {
    pub(super) fn for_estimate(estimate_bps: f64, audio: bool, pyrowave: bool) -> Option<Self> {
        if !estimate_bps.is_finite() || estimate_bps <= 0.0 {
            return None;
        }
        let estimate = estimate_bps as u32;
        // PyroWave's verified LAN path retains its existing high-throughput
        // policy; only reserve the audio payload alongside its video payload.
        let available = if pyrowave {
            estimate
        } else {
            (estimate / 10 * 9).saturating_sub(CONTROL_RESERVE_BPS)
        };
        let (available, audio_bps) = if audio {
            let available = available.saturating_sub(if pyrowave { 0 } else { AUDIO_OVERHEAD_BPS });
            let audio_bps = (available / 10)
                .clamp(MIN_AUDIO_BITRATE_BPS, MAX_AUDIO_BITRATE_BPS)
                .min(available);
            (
                available,
                (audio_bps >= MIN_AUDIO_BITRATE_BPS).then_some(audio_bps),
            )
        } else {
            (available, None)
        };
        Some(Self {
            video_bps: available.saturating_sub(audio_bps.unwrap_or(0)).max(1),
            audio_bps,
        })
    }

    pub(crate) fn initial(audio: bool, pyrowave: bool) -> Self {
        let target = if pyrowave {
            PYROWAVE_INITIAL_BITRATE_BPS
        } else {
            crate::rtc::INITIAL_BITRATE_BPS
        };
        Self::for_estimate(f64::from(target), audio, pyrowave).expect("positive initial bitrate")
    }

    /// Shared video must fit every peer. Only viewers receiving audio constrain
    /// the shared Opus encoder, so a muted slow peer cannot degrade others' audio.
    pub(super) fn combine(self, other: Self) -> Self {
        Self {
            video_bps: self.video_bps.min(other.video_bps),
            audio_bps: match (self.audio_bps, other.audio_bps) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_audio_and_video_fit_the_transport_budget_on_narrow_links() {
        for estimate in [100_000, 128_000, 256_000, 500_000, 1_500_000, 8_000_000] {
            let budget = CaptureBudget::for_estimate(f64::from(estimate), true, false).unwrap();
            let audio = budget.audio_bps.unwrap();
            assert!((MIN_AUDIO_BITRATE_BPS..=MAX_AUDIO_BITRATE_BPS).contains(&audio));
            assert!(budget.video_bps >= 32_000);
            assert!(
                budget.video_bps + audio + AUDIO_OVERHEAD_BPS + CONTROL_RESERVE_BPS
                    <= estimate / 10 * 9
            );
        }
        let narrow = CaptureBudget::for_estimate(100_000.0, true, false).unwrap();
        assert_eq!(narrow.video_bps, 46_000);
        assert_eq!(narrow.audio_bps, Some(16_000));
    }

    #[test]
    fn muted_and_unnegotiated_audio_leave_the_payload_budget_for_video() {
        let active = CaptureBudget::for_estimate(256_000.0, true, false).unwrap();
        let silent = CaptureBudget::for_estimate(256_000.0, false, false).unwrap();
        assert_eq!(silent.audio_bps, None);
        assert_eq!(
            silent.video_bps - active.video_bps,
            active.audio_bps.unwrap() + AUDIO_OVERHEAD_BPS
        );
        let fast_audio = CaptureBudget::for_estimate(8_000_000.0, true, false).unwrap();
        assert_eq!(silent.combine(fast_audio).audio_bps, fast_audio.audio_bps);
        assert_eq!(silent.combine(fast_audio).video_bps, silent.video_bps);
    }

    #[test]
    fn encoder_targets_preserve_preview_ceiling_and_the_allocated_low_bandwidth_budget() {
        let initial = CaptureBudget::initial(false, false);
        let preview = crate::rtc::BitrateController::with_initial(150_000, initial.video_bps);
        assert_eq!(preview.encoder_open_bitrate_bps(), 150_000);
        let mut desktop = crate::rtc::BitrateController::with_initial(8_000_000, initial.video_bps);
        let narrow = CaptureBudget::for_estimate(100_000.0, true, false).unwrap();
        assert_eq!(
            desktop.observe_estimate(f64::from(narrow.video_bps)),
            Some(narrow.video_bps)
        );
        assert_eq!(desktop.applied_bps() + narrow.audio_bps.unwrap(), 62_000);
    }

    #[test]
    fn pyrowave_keeps_its_lan_budget_and_invalid_feedback_is_ignored() {
        let budget = CaptureBudget::initial(true, true);
        assert_eq!(
            budget.video_bps + budget.audio_bps.unwrap(),
            PYROWAVE_INITIAL_BITRATE_BPS
        );
        for estimate in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(CaptureBudget::for_estimate(estimate, true, false), None);
        }
    }
}
