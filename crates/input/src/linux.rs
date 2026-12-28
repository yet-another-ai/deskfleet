//! Input follows the selected Linux desktop backend and its capture source IDs.

use deskfleet_linux_desktop::{Backend, backend};

use crate::{InputError, Result, TextInputFocus};

mod wayland;
mod x11;

enum LinuxBackend {
    Wayland(wayland::WaylandInput),
    X11(Box<x11::X11Input>),
}

pub(super) struct PlatformInput {
    backend: LinuxBackend,
    focus: crate::focus::FocusProbe<()>,
    _observers: crate::background_poll::ObserverRuntime,
}

impl PlatformInput {
    pub(super) fn new(display_id: u32) -> Result<Self> {
        let backend = match backend() {
            Backend::Wayland => {
                wayland::WaylandInput::new(display_id).map(LinuxBackend::Wayland)?
            }
            Backend::X11 => x11::X11Input::new(display_id)
                .map(Box::new)
                .map(LinuxBackend::X11)?,
            Backend::Unavailable => {
                return Err(InputError::Unsupported("no Linux desktop session"));
            }
        };
        let observers = crate::background_poll::ObserverRuntime::new()?;
        let focus = crate::linux_focus::probe(&observers);
        Ok(Self {
            backend,
            focus,
            _observers: observers,
        })
    }

    pub(super) fn move_pointer(&mut self, x: f64, y: f64) -> Result<()> {
        match &mut self.backend {
            LinuxBackend::Wayland(input) => input.move_pointer(x, y),
            LinuxBackend::X11(input) => input.move_pointer(x, y),
        }
    }

    pub(super) fn button(&mut self, button: u8, pressed: bool) -> Result<()> {
        let result = match &mut self.backend {
            LinuxBackend::Wayland(input) => input.button(button, pressed),
            LinuxBackend::X11(input) => input.button(button, pressed),
        };
        if result.is_ok() && button == 0 && !pressed {
            self.focus.invalidate();
        }
        result
    }

    pub(super) fn wheel(&mut self, dx: f64, dy: f64) -> Result<()> {
        match &mut self.backend {
            LinuxBackend::Wayland(input) => input.wheel(dx, dy),
            LinuxBackend::X11(input) => input.wheel(dx, dy),
        }
    }

    pub(super) fn key(&mut self, code: &str, pressed: bool, repeat: bool) -> Result<()> {
        match &mut self.backend {
            LinuxBackend::Wayland(input) => input.key(code, pressed, repeat),
            LinuxBackend::X11(input) => input.key(code, pressed, repeat),
        }
    }

    pub(super) fn text(&mut self, text: &str) -> Result<()> {
        match &mut self.backend {
            LinuxBackend::Wayland(input) => input.text(text),
            LinuxBackend::X11(input) => input.text(text),
        }
    }

    pub(super) fn set_clipboard(&mut self, text: &str) -> Result<()> {
        match &mut self.backend {
            LinuxBackend::Wayland(input) => input.set_clipboard(text),
            LinuxBackend::X11(input) => input.set_clipboard(text),
        }
    }

    pub(super) fn poll_clipboard(&mut self) -> Result<Option<String>> {
        match &mut self.backend {
            LinuxBackend::Wayland(input) => input.poll_clipboard(),
            LinuxBackend::X11(input) => input.poll_clipboard(),
        }
    }

    pub(super) fn poll_text_input_focus(&mut self) -> Option<TextInputFocus> {
        self.focus.poll()
    }

    pub(super) fn pointer_in_focused_text_input(&self) -> Option<bool> {
        None
    }
}

fn button_code(button: u8) -> Result<u32> {
    match button {
        0 => Ok(0x110), // BTN_LEFT
        1 => Ok(0x112), // BTN_MIDDLE
        2 => Ok(0x111), // BTN_RIGHT
        3 => Ok(0x113), // BTN_SIDE (browser back)
        4 => Ok(0x114), // BTN_EXTRA (browser forward)
        _ => Err(InputError::InvalidEvent("unknown mouse button")),
    }
}
