//! Keyboard ownership follows current UI geometry, not the last hover result.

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
        over_local_ui: impl FnOnce(Point<Pixels>) -> bool,
    ) -> bool {
        controls_enabled
            && !ui_capturing
            && (self.resumed
                || self.pointer_exited
                || pointer
                    .is_none_or(|position| content.contains(&position) && !over_local_ui(position)))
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
        assert!(!focus.enabled(false, true, pointer, content(), |p| toolbar().contains(&p)));
        assert!(focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
        // A layout change is also evaluated without another mouse event.
        let moved_toolbar = Bounds::new(point(px(350.), px(280.)), toolbar().size);
        assert!(!focus.enabled(true, false, pointer, content(), |p| {
            moved_toolbar.contains(&p)
        }));
        assert!(focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
    }

    #[test]
    fn local_controls_remain_local_across_state_updates_and_pointer_exit() {
        let mut focus = KeyboardFocus::default();
        let pointer = Some(toolbar().center());
        assert!(!focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
        assert!(!focus.enabled(false, true, pointer, content(), |p| toolbar().contains(&p)));
        assert!(!focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
        focus.pointer_exited();
        focus.blur();
        // Reactivation must ignore the retained pre-exit toolbar coordinates.
        assert!(focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
        focus.pointer_moved();
        assert!(!focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
        assert!(focus.enabled(true, false, None, content(), |p| toolbar().contains(&p)));
        assert!(!focus.enabled(
            true,
            false,
            Some(point(px(400.), px(20.))),
            content(),
            |p| toolbar().contains(&p)
        ));
    }

    #[test]
    fn explicit_resume_lasts_until_pointer_motion_or_focus_loss() {
        let mut focus = KeyboardFocus::default();
        let pointer = Some(toolbar().center());
        focus.resume();
        assert!(focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
        assert!(!focus.enabled(false, false, pointer, content(), |p| toolbar().contains(&p)));
        assert!(!focus.enabled(true, true, pointer, content(), |p| toolbar().contains(&p)));
        assert!(focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
        focus.pointer_moved();
        assert!(!focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
        focus.resume();
        focus.blur();
        assert!(!focus.enabled(true, false, pointer, content(), |p| toolbar().contains(&p)));
    }
}
