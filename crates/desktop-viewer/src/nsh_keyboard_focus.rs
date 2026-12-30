//! Keyboard ownership follows click/focus, not pointer hover over local UI.

use gpui::{Bounds, Pixels, Point};

#[derive(Default)]
pub(crate) struct KeyboardFocus {
    pointer_exited: bool,
    resumed: bool,
}

impl KeyboardFocus {
    pub(crate) fn pointer_moved(&mut self) {
        self.pointer_exited = false;
        self.resumed = false;
    }

    pub(crate) fn pointer_exited(&mut self) {
        // GPUI retains the last coordinates on exit; on macOS its window-hover
        // query also follows activation rather than pointer presence.
        self.pointer_exited = true;
        self.resumed = false;
    }

    pub(crate) fn resume(&mut self) {
        // Explicit Resume restores keyboard focus while still over its button.
        self.resumed = true;
    }

    pub(crate) fn blur(&mut self) {
        self.resumed = false;
    }

    pub(crate) fn enabled(
        &self,
        controls_enabled: bool,
        ui_capturing: bool,
        pointer: Option<Point<Pixels>>,
        content: Bounds<Pixels>,
    ) -> bool {
        controls_enabled
            && !ui_capturing
            && (self.resumed
                || self.pointer_exited
                || pointer.is_none_or(|position| content.contains(&position)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{point, px, size};

    fn content() -> Bounds<Pixels> {
        Bounds::new(point(px(6.), px(38.)), size(px(948.), px(596.)))
    }

    fn toolbar() -> Bounds<Pixels> {
        Bounds::new(point(px(454.), px(50.)), size(px(488.), px(42.)))
    }

    #[test]
    fn stationary_video_pointer_recovers_when_host_connection_becomes_ready() {
        let focus = KeyboardFocus::default();
        let pointer = Some(point(px(400.), px(300.)));
        assert!(!focus.enabled(false, true, pointer, content()));
        assert!(focus.enabled(true, false, pointer, content()));
        // Hovering local UI no longer disables keyboard; click/focus owns it.
        assert!(focus.enabled(true, false, Some(toolbar().center()), content()));
        assert!(focus.enabled(true, false, pointer, content()));
    }

    #[test]
    fn local_controls_remain_local_across_state_updates_and_pointer_exit() {
        let mut focus = KeyboardFocus::default();
        let pointer = Some(toolbar().center());
        // Hover over the toolbar keeps keyboard eligible; capturing still owns it.
        assert!(focus.enabled(true, false, pointer, content()));
        assert!(!focus.enabled(false, true, pointer, content()));
        assert!(!focus.enabled(true, true, pointer, content()));
        focus.pointer_exited();
        focus.blur();
        // Reactivation must ignore the retained pre-exit toolbar coordinates.
        assert!(focus.enabled(true, false, pointer, content()));
        focus.pointer_moved();
        assert!(focus.enabled(true, false, pointer, content()));
        assert!(focus.enabled(true, false, None, content()));
        assert!(!focus.enabled(true, false, Some(point(px(400.), px(20.))), content()));
    }

    #[test]
    fn explicit_resume_lasts_until_capturing_or_controls_disable() {
        let mut focus = KeyboardFocus::default();
        let pointer = Some(toolbar().center());
        focus.resume();
        assert!(focus.enabled(true, false, pointer, content()));
        assert!(!focus.enabled(false, false, pointer, content()));
        assert!(!focus.enabled(true, true, pointer, content()));
        assert!(focus.enabled(true, false, pointer, content()));
        focus.pointer_moved();
        // After resume ends, hover over the toolbar still leaves keyboard eligible.
        assert!(focus.enabled(true, false, pointer, content()));
        focus.resume();
        focus.blur();
        assert!(focus.enabled(true, false, pointer, content()));
    }
}
