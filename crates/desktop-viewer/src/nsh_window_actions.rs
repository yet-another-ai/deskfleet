//! GPUI effects for the shared viewer control policy.

use super::*;
use deskfleet_viewer_controls::{ControlState, Effect};

impl Viewer {
    pub(super) fn action(
        &mut self,
        action: ToolbarAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let effects = ControlState::from(&self.toolbar_state).effects(&action);
        self.apply_effects(effects, window, cx);
        self.sync_input(window, cx);
        cx.notify();
    }

    pub(super) fn apply_effects(
        &mut self,
        effects: Vec<Effect>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        for effect in effects {
            match effect {
                Effect::Release(preserve_modifiers) => {
                    if !preserve_modifiers {
                        self.toolbar_state.modifiers = [false; 4];
                    }
                    self.release(window, cx);
                }
                Effect::Paused(paused) => {
                    self.toolbar_state.paused = paused;
                    if !paused && self.toolbar_state.controls_enabled() && !self.toolbar.capturing()
                    {
                        self.keyboard_focus.resume();
                        self.resume_focus(window, cx);
                    }
                }
                Effect::Modifiers(selected) => self.toolbar_state.modifiers = selected,
                Effect::Chord(codes) => {
                    let events = crate::nsh_keyboard::chord_events(&codes);
                    let clip = self.clipboard.before_events(
                        self.toolbar_state.clipboard_sharing,
                        &events,
                        cx,
                    );
                    if let Err(error) = self.controls.send_chord(&self.input, events, clip) {
                        self.fail(error, window, cx);
                        return;
                    }
                }
                Effect::Fullscreen(fullscreen) => {
                    if window.is_fullscreen() != fullscreen {
                        window.toggle_fullscreen();
                    }
                }
                Effect::ReverseScroll(on) => self.toolbar_state.reverse_scroll = on,
                Effect::Rotation(rotation) => {
                    self.toolbar_state.rotation = rotation;
                    self.video.borrow_mut().set_rotation(rotation, window);
                }
                Effect::ClipboardSharing(on) => {
                    self.toolbar_state.clipboard_sharing = on;
                    if on {
                        self.sync_local_clipboard(window, cx);
                    }
                }
                Effect::SyncClipboard => {
                    let event = self
                        .clipboard
                        .explicit(self.toolbar_state.controls_enabled(), cx);
                    self.send(event, window, cx);
                }
                Effect::SecureAttention => {
                    self.send([InputEvent::SecureAttention], window, cx);
                    if !self.toolbar.capturing() {
                        self.keyboard_focus.resume();
                        self.resume_focus(window, cx);
                    }
                }
                Effect::Emit(event) => {
                    if let Err(error) = self.sink.emit(event) {
                        self.fail(error, window, cx);
                        return;
                    }
                }
                Effect::Close => {
                    self.close(true, window, cx);
                    return;
                }
                Effect::Keyboard(_)
                | Effect::Text(_)
                | Effect::Drawer(_)
                | Effect::KeyboardSecure(_)
                | Effect::TextFocus(_)
                | Effect::AutoKeyboard(_)
                | Effect::PinchZoom(_)
                | Effect::ResetZoom
                | Effect::RelativeMouse(_)
                | Effect::DragButton(_)
                | Effect::RelativeMouseBeforeDrag(_)
                | Effect::ResetPointer
                | Effect::PasteShift(_) => {}
            }
        }
    }
}
