//! Helpers for excluding DeskFleet privacy-screen cover windows from capture.
//!
//! The desktop app titles those Electron covers `"DeskFleet Privacy Screen"`.
//! Windows excludes them with `WDA_EXCLUDEFROMCAPTURE`. macOS ScreenCaptureKit
//! ignores window-sharing flags for display capture, so the macOS backend
//! filters by this title and refreshes `SCContentFilter` when covers appear
//! after stream creation (viewer connect race or mid-session toggle).

use std::time::{Duration, Instant};

/// Native title of the Electron privacy-screen cover window.
pub const PRIVACY_SCREEN_WINDOW_TITLE: &str = "DeskFleet Privacy Screen";

/// How often macOS capture re-queries shareable content for privacy covers.
///
/// Covers are created in the Electron main process after the daemon reports
/// active viewers, so the first few refreshes must land soon after stream
/// start. Mid-session toggles reuse the same cadence.
pub const PRIVACY_EXCLUSION_REFRESH_INTERVAL: Duration = Duration::from_millis(250);

/// Returns whether `title` identifies a DeskFleet privacy-screen cover window.
#[must_use]
pub fn is_privacy_screen_title(title: &str) -> bool {
    title == PRIVACY_SCREEN_WINDOW_TITLE
}

/// Returns whether enough time has elapsed to re-query privacy-window exclusions.
#[must_use]
pub fn privacy_exclusion_refresh_due(
    last_refresh: Option<Instant>,
    now: Instant,
    interval: Duration,
) -> bool {
    last_refresh.is_none_or(|last| now.saturating_duration_since(last) >= interval)
}

/// Returns whether the set of excluded privacy-window IDs changed.
#[must_use]
pub fn privacy_window_ids_changed(previous: &[u32], next: &[u32]) -> bool {
    previous != next
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn privacy_screen_title_matches_desktop_cover_window() {
        assert!(is_privacy_screen_title(PRIVACY_SCREEN_WINDOW_TITLE));
        assert!(!is_privacy_screen_title("DeskFleet"));
        assert!(!is_privacy_screen_title(""));
    }

    #[test]
    fn exclusion_refresh_is_due_without_a_prior_refresh_or_after_the_interval() {
        let now = Instant::now();
        assert!(privacy_exclusion_refresh_due(
            None,
            now,
            PRIVACY_EXCLUSION_REFRESH_INTERVAL
        ));
        assert!(!privacy_exclusion_refresh_due(
            Some(now),
            now,
            PRIVACY_EXCLUSION_REFRESH_INTERVAL
        ));
        assert!(privacy_exclusion_refresh_due(
            Some(now),
            now + PRIVACY_EXCLUSION_REFRESH_INTERVAL,
            PRIVACY_EXCLUSION_REFRESH_INTERVAL
        ));
    }

    #[test]
    fn privacy_window_id_sets_compare_by_contents() {
        assert!(!privacy_window_ids_changed(&[1, 2], &[1, 2]));
        assert!(privacy_window_ids_changed(&[], &[7]));
        assert!(privacy_window_ids_changed(&[7], &[]));
        assert!(privacy_window_ids_changed(&[1, 2], &[2, 1]));
    }
}
