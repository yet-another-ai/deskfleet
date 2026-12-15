//! Windows Win32 text-input focus detection via GetGUIThreadInfo.

#![allow(unsafe_code)]

use windows::Win32::Foundation::{POINT, RECT};
use windows::Win32::UI::WindowsAndMessaging::{
    GUI_CARETBLINKING, GUITHREADINFO, GWL_STYLE, GetClassNameW, GetCursorPos, GetGUIThreadInfo,
    GetWindowLongW, GetWindowRect,
};

use crate::focus::{TextInputFocus, classify_windows_focus};

pub(super) struct WindowsFocusMonitor {
    last_focused_rect: Option<RECT>,
}

impl WindowsFocusMonitor {
    pub(super) fn new() -> Self {
        Self {
            last_focused_rect: None,
        }
    }

    pub(super) fn contains_cursor(&self) -> Option<bool> {
        let rect = self.last_focused_rect?;
        if rect.right <= rect.left || rect.bottom <= rect.top {
            return None;
        }
        let mut cursor = POINT::default();
        // SAFETY: `cursor` is a valid writable POINT.
        unsafe { GetCursorPos(&mut cursor) }.ok()?;
        Some(
            cursor.x >= rect.left
                && cursor.x <= rect.right
                && cursor.y >= rect.top
                && cursor.y <= rect.bottom,
        )
    }

    pub(super) fn poll(&mut self) -> Option<TextInputFocus> {
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: `info.cbSize` is initialized to the exact struct size; thread 0 queries the foreground thread.
        if unsafe { GetGUIThreadInfo(0, &mut info) }.is_err() {
            self.last_focused_rect = None;
            return None;
        }
        let has_caret = !info.hwndCaret.0.is_null() || info.flags.contains(GUI_CARETBLINKING);
        if info.hwndFocus.0.is_null() {
            self.last_focused_rect = None;
            return Some(TextInputFocus {
                focused: has_caret,
                secure: false,
                activated: false,
            });
        }
        let mut buffer = [0u16; 128];
        // SAFETY: `info.hwndFocus` is a window handle from `GetGUIThreadInfo`; buffer length is in UTF-16 code units.
        let len = unsafe { GetClassNameW(info.hwndFocus, &mut buffer) };
        let class_name = (len > 0).then(|| String::from_utf16_lossy(&buffer[..len as usize]));
        // SAFETY: Reading GWL_STYLE on a window handle returns 0 if the window disappeared.
        let style = unsafe { GetWindowLongW(info.hwndFocus, GWL_STYLE) } as u32;
        let focus = classify_windows_focus(class_name.as_deref(), style, has_caret);
        self.last_focused_rect = if focus.focused {
            let mut rect = RECT::default();
            // SAFETY: `info.hwndFocus` is a valid handle from `GetGUIThreadInfo` and `rect` is writable.
            unsafe { GetWindowRect(info.hwndFocus, &mut rect) }
                .ok()
                .map(|()| rect)
        } else {
            None
        };
        Some(focus)
    }
}
