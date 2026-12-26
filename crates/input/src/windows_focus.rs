//! Windows text-input focus detection via UI Automation with Win32 fallback.

#![allow(unsafe_code)]

use windows::Win32::Foundation::{POINT, RECT};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationValuePattern,
    UIA_CONTROLTYPE_ID, UIA_ComboBoxControlTypeId, UIA_CustomControlTypeId,
    UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_GroupControlTypeId,
    UIA_PaneControlTypeId, UIA_ValuePatternId, UIA_WindowControlTypeId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GUI_CARETBLINKING, GUITHREADINFO, GWL_STYLE, GetClassNameW, GetCursorPos, GetGUIThreadInfo,
    GetWindowLongW, GetWindowRect,
};
use windows::core::Interface;

use crate::focus::{
    FocusProbe, FocusSample, TextInputFocus, WindowsUiaControlType, WindowsUiaElementInfo,
    classify_windows_focus, classify_windows_uia_element,
};

const UIA_TIMEOUT_MS: u32 = 50;

struct ComGuard(bool);

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: Matches the successful `CoInitializeEx` on this thread.
            unsafe { CoUninitialize() };
        }
    }
}

struct UiaClient {
    // Declared before `_com` so the COM interface releases before `CoUninitialize`.
    automation: IUIAutomation,
    _com: ComGuard,
}

impl UiaClient {
    fn new() -> Option<Self> {
        // MTA creates no hidden window on this worker thread, so `SetThreadDesktop`
        // can continue switching between `Default` and `Winlogon` desktops.
        // SAFETY: Standard per-thread COM initialization.
        let com = ComGuard(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok());
        // SAFETY: Instantiating the system in-process UI Automation COM server.
        let automation: IUIAutomation = unsafe {
            CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))
        }
        .ok()?;
        if let Ok(uia2) = automation.cast::<IUIAutomation2>() {
            // SAFETY: `uia2` is a live COM interface on this thread.
            unsafe {
                let _ = uia2.SetConnectionTimeout(UIA_TIMEOUT_MS);
                let _ = uia2.SetTransactionTimeout(UIA_TIMEOUT_MS);
            }
        }
        Some(Self {
            automation,
            _com: com,
        })
    }

    fn poll(&self, has_caret: bool) -> Option<(TextInputFocus, Option<RECT>)> {
        // SAFETY: `self.automation` is a valid COM interface on this thread.
        let element = unsafe { self.automation.GetFocusedElement() }.ok()?;
        // SAFETY: `element` is a valid `IUIAutomationElement` returned by UIA.
        let enabled = unsafe { element.CurrentIsEnabled() }
            .ok()
            .map(|b| b.as_bool());
        // SAFETY: `element` is a valid `IUIAutomationElement` returned by UIA.
        let is_password = unsafe { element.CurrentIsPassword() }
            .ok()
            .is_some_and(|b| b.as_bool());
        // SAFETY: `element` is a valid `IUIAutomationElement` returned by UIA.
        let control_type = unsafe { element.CurrentControlType() }
            .ok()
            .map(map_control_type);
        // SAFETY: `GetCurrentPatternAs` returns `Err` when the element does not implement `ValuePattern`.
        let value_is_read_only = unsafe {
            element
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
                .and_then(|pattern| pattern.CurrentIsReadOnly().ok())
                .map(|b| b.as_bool())
        };
        let focus = classify_windows_uia_element(WindowsUiaElementInfo {
            control_type,
            enabled,
            is_password,
            value_is_read_only,
            has_caret,
        });
        let rect = if focus.focused {
            // SAFETY: `element` is a valid `IUIAutomationElement` returned by UIA.
            unsafe { element.CurrentBoundingRectangle() }.ok()
        } else {
            None
        };
        tracing::trace!(
            ?control_type,
            ?enabled,
            is_password,
            ?value_is_read_only,
            has_caret,
            ?focus,
            "Windows UIA focus sample"
        );
        Some((focus, rect))
    }
}

fn map_control_type(id: UIA_CONTROLTYPE_ID) -> WindowsUiaControlType {
    if id == UIA_EditControlTypeId {
        WindowsUiaControlType::Edit
    } else if id == UIA_ComboBoxControlTypeId {
        WindowsUiaControlType::ComboBox
    } else if id == UIA_DocumentControlTypeId {
        WindowsUiaControlType::Document
    } else if id == UIA_PaneControlTypeId
        || id == UIA_CustomControlTypeId
        || id == UIA_GroupControlTypeId
        || id == UIA_WindowControlTypeId
    {
        WindowsUiaControlType::Container
    } else {
        WindowsUiaControlType::Other
    }
}

pub(super) fn probe(runtime: &crate::background_poll::ObserverRuntime) -> FocusProbe<RECT> {
    FocusProbe::new(runtime, || {
        let mut monitor = WindowsFocusMonitor::new();
        // Desktop handles and binding generations are thread-local. Bind this
        // observer independently before querying COM, including in the service.
        let mut desktop = None;
        move |_| {
            let Ok(generation) = deskfleet_windows_desktop::desktop::bind_input_desktop() else {
                return FocusSample {
                    focus: None,
                    rect: None,
                };
            };
            if desktop.replace(generation) != Some(generation) {
                monitor.reset();
            }
            monitor.poll()
        }
    })
}

struct WindowsFocusMonitor {
    uia: Option<UiaClient>,
    uia_unavailable: bool,
}

impl FocusProbe<RECT> {
    pub(super) fn contains_cursor(&self) -> Option<bool> {
        let rect = self.rect?;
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
}

impl WindowsFocusMonitor {
    fn new() -> Self {
        Self {
            uia: None,
            uia_unavailable: false,
        }
    }

    fn reset(&mut self) {
        *self = Self::new();
    }

    fn poll(&mut self) -> FocusSample<RECT> {
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: `info.cbSize` is initialized to the exact struct size; thread 0 queries the foreground thread.
        let gui_ok = unsafe { GetGUIThreadInfo(0, &mut info) }.is_ok();
        let has_caret =
            gui_ok && (!info.hwndCaret.0.is_null() || info.flags.contains(GUI_CARETBLINKING));

        if let Some((focus, rect)) = self.poll_uia(has_caret) {
            return FocusSample {
                focus: Some(focus),
                rect,
            };
        }

        if !gui_ok {
            return FocusSample {
                focus: None,
                rect: None,
            };
        }
        if info.hwndFocus.0.is_null() {
            return FocusSample {
                focus: Some(TextInputFocus {
                    focused: has_caret,
                    secure: false,
                    activated: false,
                }),
                rect: None,
            };
        }
        let mut buffer = [0u16; 128];
        // SAFETY: `info.hwndFocus` is a window handle from `GetGUIThreadInfo`; buffer length is in UTF-16 code units.
        let len = unsafe { GetClassNameW(info.hwndFocus, &mut buffer) };
        let class_name = (len > 0).then(|| String::from_utf16_lossy(&buffer[..len as usize]));
        // SAFETY: Reading GWL_STYLE on a window handle returns 0 if the window disappeared.
        let style = unsafe { GetWindowLongW(info.hwndFocus, GWL_STYLE) } as u32;
        let focus = classify_windows_focus(class_name.as_deref(), style, has_caret);
        let rect = if focus.focused {
            let mut rect = RECT::default();
            // SAFETY: `info.hwndFocus` is a valid handle from `GetGUIThreadInfo` and `rect` is writable.
            unsafe { GetWindowRect(info.hwndFocus, &mut rect) }
                .ok()
                .map(|()| rect)
        } else {
            None
        };
        FocusSample {
            focus: Some(focus),
            rect,
        }
    }

    fn poll_uia(&mut self, has_caret: bool) -> Option<(TextInputFocus, Option<RECT>)> {
        if self.uia.is_none() && !self.uia_unavailable {
            self.uia = UiaClient::new();
            if self.uia.is_none() {
                self.uia_unavailable = true;
            }
        }
        self.uia.as_ref()?.poll(has_caret)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uia_client_initializes_in_mta_without_blocking_desktop_binding() {
        std::thread::spawn(|| {
            let mut monitor = WindowsFocusMonitor::new();
            let _ = monitor.poll();
            // Verify COM MTA + UIA queries do not create windows/hooks on this
            // thread that would block `SetThreadDesktop` across desktop switches.
            if let Ok(before) = deskfleet_windows_desktop::desktop::bind_input_desktop() {
                monitor.reset();
                let _ = monitor.poll();
                let after = deskfleet_windows_desktop::desktop::bind_input_desktop().unwrap();
                assert_eq!(before, after);
            }
        })
        .join()
        .unwrap();
    }
}
