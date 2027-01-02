//! Geometry and animation helpers for keeping a focused input clear of the
//! software keyboard, matching the iOS backend (`avoid_keyboard` /
//! `pan_for_keyboard`).

/// Clearance kept between a focused input's bottom edge and the top of the
/// software keyboard (in surface vp), matching the iOS backend.
pub(crate) const KEYBOARD_MARGIN_VP: f32 = 12.0;

/// Minimum pan difference (in vp) before updating the container's translation.
pub(crate) const PAN_EPSILON_VP: f32 = 0.5;

/// Default keyboard transition duration (ms) used when the host reports no
/// explicit duration (e.g. focus moving between inputs while the keyboard is
/// already open), matching iOS `KeyboardMotion::now(0.25)`.
pub(crate) const DEFAULT_KEYBOARD_DURATION_MS: f64 = 250.0;

/// Minimum vertical height cap (in vp) used to decide whether a scroll view
/// above the keyboard has enough room to reveal at least one line of input
/// without falling back to container panning.
const MIN_SCROLL_REVEAL_BAND_VP: f32 = 64.0;

/// Resolves the animation duration (ms) for a keyboard pan transition.
pub(crate) fn resolve_keyboard_duration_ms(env_duration_ms: f32, reduce_motion: bool) -> f64 {
    if reduce_motion {
        return 0.0;
    }
    if env_duration_ms.is_finite() && env_duration_ms > 0.0 {
        f64::from(env_duration_ms)
    } else {
        DEFAULT_KEYBOARD_DURATION_MS
    }
}

/// Extra bottom inset needed on a scroll view whose bottom edge sits at
/// `scroll_bottom` when the software keyboard top is at `keyboard_top`.
pub(crate) fn scroll_keyboard_inset(scroll_bottom: f32, keyboard_top: f32) -> f32 {
    if !scroll_bottom.is_finite() || !keyboard_top.is_finite() {
        return 0.0;
    }
    (scroll_bottom - keyboard_top).max(0.0)
}

/// Whether a vertical scroll view whose top sits at `scroll_top` has enough
/// visible vertical space above `keyboard_top` to reveal an input of height
/// `input_height` with `margin` clearance.
///
/// Tall multiline inputs inside a normal scroll view still scroll in place
/// (the required band is capped at one comfortable input row), while a short
/// scroll view trapped near or beneath `keyboard_top` falls through to panning
/// its enclosing Screen, Modal, or Root.
pub(crate) fn scroll_can_clear_input(
    scroll_top: f32,
    keyboard_top: f32,
    input_height: f32,
    margin: f32,
) -> bool {
    if !scroll_top.is_finite()
        || !keyboard_top.is_finite()
        || !input_height.is_finite()
        || !margin.is_finite()
    {
        return false;
    }
    let available = keyboard_top - scroll_top;
    let needed = input_height.clamp(0.0, MIN_SCROLL_REVEAL_BAND_VP) + margin.max(0.0);
    available >= needed
}

/// Vertical scroll delta (positive scrolls down to move content up) needed so
/// `[input_top, input_bottom]` sits within `[visible_top, visible_bottom]`
/// with `margin` clearance.
pub(crate) fn scroll_reveal_delta(
    visible_top: f32,
    visible_bottom: f32,
    input_top: f32,
    input_bottom: f32,
    margin: f32,
) -> f32 {
    if !visible_top.is_finite()
        || !visible_bottom.is_finite()
        || !input_top.is_finite()
        || !input_bottom.is_finite()
        || !margin.is_finite()
    {
        return 0.0;
    }
    let visible_height = visible_bottom - visible_top;
    if visible_height <= 0.0 || input_bottom <= input_top {
        return 0.0;
    }
    let margin = margin.max(0.0);
    let target_top = input_top - margin;
    let target_bottom = input_bottom + margin;
    if target_top >= visible_top && target_bottom <= visible_bottom {
        return 0.0;
    }
    if target_bottom - target_top > visible_height {
        // Input plus margins is taller than the visible band: bring the top
        // edge in if scrolled above, else scroll down without pushing the top
        // edge past `visible_top`.
        if input_top < visible_top {
            input_top - visible_top
        } else if input_bottom > visible_bottom {
            (input_bottom - visible_bottom).min(input_top - visible_top)
        } else {
            0.0
        }
    } else if target_bottom > visible_bottom {
        target_bottom - visible_bottom
    } else {
        target_top - visible_top
    }
}

/// Upward pan distance (in vp) needed for a focused input outside any scroll
/// view whose unpanned bottom edge sits at `unpanned_input_bottom`.
pub(crate) fn pan_shift(
    unpanned_input_bottom: f32,
    keyboard_top: f32,
    keyboard_height: f32,
    margin: f32,
) -> f32 {
    if !unpanned_input_bottom.is_finite()
        || !keyboard_top.is_finite()
        || !keyboard_height.is_finite()
        || !margin.is_finite()
        || keyboard_height <= 0.0
    {
        return 0.0;
    }
    (unpanned_input_bottom + margin.max(0.0) - keyboard_top).clamp(0.0, keyboard_height)
}

/// Returns whether a container's pan translation should be updated from
/// `current_shift` to `next_shift`.
pub(crate) fn should_update_pan(current_shift: f32, next_shift: f32) -> bool {
    (current_shift - next_shift).abs() > PAN_EPSILON_VP
        || (next_shift == 0.0 && current_shift != 0.0)
}

/// Tracks in-flight engine flushes waiting for the app to lay out around a
/// newly shown or resized software keyboard.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PendingKeyboard {
    generation: u64,
    pending: Option<u64>,
}

impl PendingKeyboard {
    pub(crate) fn begin_wait(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.pending = Some(self.generation);
        self.generation
    }

    pub(crate) fn cancel(&mut self) {
        self.pending = None;
    }

    pub(crate) fn pending_generation(&self) -> Option<u64> {
        self.pending
    }

    pub(crate) fn is_pending(&self) -> bool {
        self.pending.is_some()
    }

    /// Consumes the pending wait only if `generation` matches the latest
    /// keyboard height update, ignoring stale flushes from earlier resizes or
    /// cancelled waits after the keyboard hid.
    pub(crate) fn settle(&mut self, generation: u64) -> bool {
        if self.pending == Some(generation) {
            self.pending = None;
            true
        } else {
            false
        }
    }
}

/// Smooth ease-out cubic animation for container keyboard panning, ticked from
/// the surface's VSync frame clock so non-scroll content moves smoothly along
/// with the software keyboard.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct KeyboardPanAnimation {
    start_ms: Option<f64>,
    from: f32,
    to: f32,
    duration_ms: f64,
}

impl KeyboardPanAnimation {
    pub(crate) fn new(from: f32, to: f32, duration_ms: f64) -> Self {
        Self {
            start_ms: None,
            from,
            to,
            duration_ms: if duration_ms.is_finite() {
                duration_ms.max(0.0)
            } else {
                0.0
            },
        }
    }

    pub(crate) fn target(&self) -> f32 {
        self.to
    }

    /// Samples the pan shift at VSync timestamp `now_ms`, returning
    /// `(current_shift, still_running)`.
    pub(crate) fn sample(&mut self, now_ms: f64) -> (f32, bool) {
        if self.duration_ms <= 0.0 || !now_ms.is_finite() {
            return (self.to, false);
        }
        let start = *self.start_ms.get_or_insert(now_ms);
        let t = ((now_ms - start) / self.duration_ms).clamp(0.0, 1.0) as f32;
        let eased = 1.0 - (1.0 - t).powi(3);
        let value = self.from + (self.to - self.from) * eased;
        if t >= 1.0 {
            (self.to, false)
        } else {
            (value, true)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_duration_honoring_reduce_motion_and_default_fallback() {
        assert_eq!(resolve_keyboard_duration_ms(300.0, false), 300.0);
        assert_eq!(
            resolve_keyboard_duration_ms(0.0, false),
            DEFAULT_KEYBOARD_DURATION_MS
        );
        assert_eq!(
            resolve_keyboard_duration_ms(f32::NAN, false),
            DEFAULT_KEYBOARD_DURATION_MS
        );
        assert_eq!(resolve_keyboard_duration_ms(300.0, true), 0.0);
    }

    #[test]
    fn scroll_inset_measures_only_covered_bottom_band() {
        assert_eq!(scroll_keyboard_inset(820.0, 490.0), 330.0);
        assert_eq!(scroll_keyboard_inset(450.0, 490.0), 0.0);
        assert_eq!(scroll_keyboard_inset(490.0, 490.0), 0.0);
        assert_eq!(scroll_keyboard_inset(f32::NAN, 490.0), 0.0);
    }

    #[test]
    fn scroll_can_clear_input_handles_normal_tall_and_trapped_scrolls() {
        // Normal scroll with plenty of space above keyboard
        assert!(scroll_can_clear_input(
            100.0,
            490.0,
            48.0,
            KEYBOARD_MARGIN_VP
        ));
        // Tall multiline input in a full-screen scroll still uses scroll avoidance
        assert!(scroll_can_clear_input(
            100.0,
            490.0,
            500.0,
            KEYBOARD_MARGIN_VP
        ));
        // Short scroll trapped right at or below the keyboard edge falls back to pan
        assert!(!scroll_can_clear_input(
            470.0,
            490.0,
            48.0,
            KEYBOARD_MARGIN_VP
        ));
        assert!(!scroll_can_clear_input(
            520.0,
            490.0,
            48.0,
            KEYBOARD_MARGIN_VP
        ));
    }

    #[test]
    fn scroll_reveal_delta_scrolls_covered_bottom_input_above_keyboard() {
        // Issue #68 reproducer: <View height=700 /><OtpInput height=48 /> inside Scroll
        assert_eq!(
            scroll_reveal_delta(0.0, 490.0, 700.0, 748.0, KEYBOARD_MARGIN_VP),
            270.0
        );
        // Partially covered by keyboard
        assert_eq!(
            scroll_reveal_delta(0.0, 490.0, 460.0, 508.0, KEYBOARD_MARGIN_VP),
            30.0
        );
    }

    #[test]
    fn scroll_reveal_delta_preserves_visible_input_and_reveals_top_overflow() {
        // Already clear of top and keyboard with margin
        assert_eq!(
            scroll_reveal_delta(0.0, 490.0, 100.0, 148.0, KEYBOARD_MARGIN_VP),
            0.0
        );
        // Scrolled past the top edge of the scroll view
        assert_eq!(
            scroll_reveal_delta(0.0, 490.0, -80.0, -32.0, KEYBOARD_MARGIN_VP),
            -92.0
        );
    }

    #[test]
    fn scroll_reveal_delta_clamps_tall_multiline_inputs_without_hiding_top() {
        // Input taller than visible area: scrolls down only until its top meets visible_top
        assert_eq!(
            scroll_reveal_delta(0.0, 490.0, 50.0, 700.0, KEYBOARD_MARGIN_VP),
            50.0
        );
        // Tall input already above top: scrolls back up to visible_top
        assert_eq!(
            scroll_reveal_delta(0.0, 490.0, -40.0, 610.0, KEYBOARD_MARGIN_VP),
            -40.0
        );
        // Degenerate or invisible scroll band
        assert_eq!(
            scroll_reveal_delta(500.0, 490.0, 700.0, 748.0, KEYBOARD_MARGIN_VP),
            0.0
        );
    }

    #[test]
    fn pan_shift_clamps_to_keyboard_height_and_handles_clear_inputs() {
        // Input clear of keyboard
        assert_eq!(pan_shift(400.0, 490.0, 330.0, KEYBOARD_MARGIN_VP), 0.0);
        // Input partially covered
        assert_eq!(pan_shift(740.0, 490.0, 330.0, KEYBOARD_MARGIN_VP), 262.0);
        // Input at very bottom: never pans more than keyboard_height
        assert_eq!(pan_shift(820.0, 490.0, 330.0, KEYBOARD_MARGIN_VP), 330.0);
        // Keyboard hidden
        assert_eq!(pan_shift(820.0, 820.0, 0.0, KEYBOARD_MARGIN_VP), 0.0);
    }

    #[test]
    fn should_update_pan_always_allows_exact_reset_to_zero() {
        assert!(!should_update_pan(100.0, 100.3));
        assert!(should_update_pan(100.0, 101.0));
        assert!(should_update_pan(0.2, 0.0));
        assert!(!should_update_pan(0.0, 0.0));
    }

    #[test]
    fn pan_animation_eases_smoothly_and_settles_at_exact_target() {
        let mut anim = KeyboardPanAnimation::new(0.0, 200.0, 250.0);
        assert_eq!(anim.target(), 200.0);
        let (v0, running0) = anim.sample(1000.0);
        assert_eq!(v0, 0.0);
        assert!(running0);
        let (v_mid, running_mid) = anim.sample(1125.0);
        // Ease-out cubic at t=0.5 is 1 - 0.125 = 0.875 => 175.0
        assert!((v_mid - 175.0).abs() < 1e-3, "v_mid={v_mid}");
        assert!(running_mid);
        let (v_end, running_end) = anim.sample(1250.0);
        assert_eq!(v_end, 200.0);
        assert!(!running_end);

        // Zero-duration animation snaps immediately
        let mut instant = KeyboardPanAnimation::new(100.0, 0.0, 0.0);
        assert_eq!(instant.sample(2000.0), (0.0, false));
    }

    #[test]
    fn pending_keyboard_matches_latest_generation_and_ignores_stale_or_hidden() {
        let mut state = PendingKeyboard::default();
        assert!(!state.is_pending());
        assert_eq!(state.pending_generation(), None);

        // Keyboard opens (gen 1) then resizes before flush completes (gen 2).
        let g1 = state.begin_wait();
        let g2 = state.begin_wait();
        assert_ne!(g1, g2);
        assert!(state.is_pending());
        assert_eq!(state.pending_generation(), Some(g2));

        // Earlier flush (g1) is ignored; latest flush (g2) settles cleanly.
        assert!(!state.settle(g1));
        assert!(state.is_pending());
        assert!(state.settle(g2));
        assert!(!state.is_pending());
        assert!(!state.settle(g2));

        // Keyboard opens (g3) then hides before flush arrives: stale flush ignored.
        let g3 = state.begin_wait();
        state.cancel();
        assert!(!state.is_pending());
        assert!(!state.settle(g3));
    }

    #[test]
    fn lifted_bottom_sheet_target_geometry_avoids_double_pan_and_phantom_inset() {
        // 412x888 surface with 336vp IME => keyboard_top = 552.
        // A short bottom sheet lifts via LayoutAnimation::Keyboard to sit above
        // keyboard_top: scroll target [382, 540], input target [412, 454].
        let keyboard_top = 552.0;
        let keyboard_height = 336.0;
        assert!(scroll_can_clear_input(
            382.0,
            keyboard_top,
            42.0,
            KEYBOARD_MARGIN_VP
        ));
        assert_eq!(scroll_keyboard_inset(540.0, keyboard_top), 0.0);
        assert_eq!(
            scroll_reveal_delta(382.0, 540.0, 412.0, 454.0, KEYBOARD_MARGIN_VP),
            0.0
        );
        // Even for a non-scroll bottom sheet that already lifted its input to
        // bottom = 540, pan_shift must stay 0 (no double-lift).
        assert_eq!(
            pan_shift(540.0, keyboard_top, keyboard_height, KEYBOARD_MARGIN_VP),
            0.0
        );
    }
}
