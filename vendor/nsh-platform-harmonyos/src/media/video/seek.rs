//! Seekability, duration reporting, and initial seek clamping for `<Video>`.

pub(super) fn is_seekable(live: bool, raw_duration: i32) -> bool {
    !live && raw_duration > 0
}

pub(super) fn reported_duration_secs(live: bool, raw_duration: i32) -> f64 {
    if is_seekable(live, raw_duration) {
        f64::from(raw_duration) / 1000.0
    } else {
        -1.0
    }
}

pub(super) fn clamp_initial_seek(target_ms: i32, raw_duration: i32, paused: bool) -> i32 {
    let limit = if paused {
        raw_duration.saturating_sub(100).max(0)
    } else {
        raw_duration.max(0)
    };
    target_ms.max(0).min(limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seekability_and_reported_duration_handle_live_and_unknown_streams() {
        assert!(is_seekable(false, 5000));
        assert!(!is_seekable(true, 5000));
        assert!(!is_seekable(false, 0));
        assert!(!is_seekable(false, -1));
        assert!(!is_seekable(true, -1));

        assert_eq!(reported_duration_secs(false, 5000), 5.0);
        assert_eq!(reported_duration_secs(false, 1250), 1.25);
        assert_eq!(reported_duration_secs(true, 5000), -1.0);
        assert_eq!(reported_duration_secs(false, 0), -1.0);
        assert_eq!(reported_duration_secs(false, -1), -1.0);
        assert_eq!(reported_duration_secs(true, 0), -1.0);
    }

    #[test]
    fn initial_seek_clamps_paused_past_end_before_eof() {
        assert_eq!(clamp_initial_seek(10_000, 5000, true), 4900);
        assert_eq!(clamp_initial_seek(5000, 5000, true), 4900);
        assert_eq!(clamp_initial_seek(4950, 5000, true), 4900);
        assert_eq!(clamp_initial_seek(2000, 5000, true), 2000);
        assert_eq!(clamp_initial_seek(0, 5000, true), 0);
        assert_eq!(clamp_initial_seek(-100, 5000, true), 0);
        assert_eq!(clamp_initial_seek(500, 50, true), 0);

        assert_eq!(clamp_initial_seek(10_000, 5000, false), 5000);
        assert_eq!(clamp_initial_seek(2000, 5000, false), 2000);
        assert_eq!(clamp_initial_seek(-100, 5000, false), 0);
    }
}
