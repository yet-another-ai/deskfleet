//! Platform-neutral host state and action contract for embedded native controls.

use crate::protocol::UiState;
use crate::rotation::VideoRotation;
#[cfg(any(
    test,
    not(any(target_os = "android", target_os = "ios", target_env = "ohos"))
))]
use deskfleet_viewer_controls::InputAvailability;
pub(crate) use deskfleet_viewer_controls::ToolbarAction;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct ToolbarState {
    pub(crate) ui: UiState,
    pub(crate) mobile: bool,
    pub(crate) relative_mouse: bool,
    pub(crate) dragging: bool,
    pub(crate) keyboard_open: bool,
    pub(crate) auto_keyboard: bool,
    pub(crate) input_secure: bool,
    pub(crate) composing_text: String,
    pub(crate) paste_shift: bool,
    /// One-shot modifiers: Control, Alt, Shift, Meta.
    pub(crate) modifiers: [bool; 4],
    pub(crate) paused: bool,
    pub(crate) reverse_scroll: bool,
    pub(crate) clipboard_sharing: bool,
    /// Mobile hosts present a local pinch zoom when enabled.
    pub(crate) pinch_zoom: bool,
    pub(crate) rotation: VideoRotation,
    pub(crate) fullscreen: bool,
    pub(crate) can_drawer: bool,
    pub(crate) drawer: bool,
    pub(crate) dark: bool,
    /// Host window avoid-area / IME insets `[left, top, right, bottom]` in points.
    pub(crate) insets: [f32; 4],
}

impl Default for ToolbarState {
    fn default() -> Self {
        Self {
            ui: UiState::default(),
            mobile: false,
            relative_mouse: false,
            dragging: false,
            keyboard_open: false,
            auto_keyboard: true,
            input_secure: false,
            composing_text: String::new(),
            paste_shift: false,
            modifiers: [false; 4],
            paused: false,
            reverse_scroll: false,
            clipboard_sharing: true,
            pinch_zoom: true,
            rotation: VideoRotation::Deg0,
            fullscreen: false,
            can_drawer: false,
            drawer: false,
            dark: false,
            insets: [0.; 4],
        }
    }
}

impl ToolbarState {
    #[cfg(test)]
    pub(crate) fn dark(&self) -> bool {
        match self.ui.theme.as_deref() {
            Some("dark") => true,
            Some("light") => false,
            _ => self.dark,
        }
    }

    #[cfg(any(
        test,
        not(any(target_os = "android", target_os = "ios", target_env = "ohos"))
    ))]
    pub(crate) fn controls_enabled(&self) -> bool {
        self.input_availability().available() && !self.paused
    }

    #[cfg(any(
        test,
        not(any(target_os = "android", target_os = "ios", target_env = "ohos"))
    ))]
    pub(crate) fn input_availability(&self) -> InputAvailability {
        InputAvailability {
            status: self.ui.status,
            control: self.ui.control,
            input_ready: self.ui.input_ready,
            secure_attention: self.ui.secure_attention,
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
impl From<&ToolbarState> for deskfleet_viewer_controls::ControlState {
    fn from(state: &ToolbarState) -> Self {
        Self {
            ui: state.input_availability(),
            mobile: state.mobile,
            paused: state.paused,
            relative_mouse: state.relative_mouse,
            dragging: state.dragging,
            relative_mouse_before_drag: None,
            keyboard_open: state.keyboard_open,
            auto_keyboard: state.auto_keyboard,
            text_focus: deskfleet_viewer_controls::TextFocusState::default(),
            modifiers: state.modifiers,
            fullscreen: state.fullscreen,
            can_drawer: state.can_drawer,
            drawer: state.drawer,
        }
    }
}
