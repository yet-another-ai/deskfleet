//! Remote host text-input focus classification shared across platform detectors.

use serde::{Deserialize, Serialize};

/// Whether a remote text input currently owns keyboard focus.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct TextInputFocus {
    pub focused: bool,
    #[serde(default)]
    pub secure: bool,
    /// True when the user explicitly clicked inside an already-focused input.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub activated: bool,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct FocusSample<R> {
    pub(crate) focus: Option<TextInputFocus>,
    pub(crate) rect: Option<R>,
}

/// Non-blocking coordinator for probing the current process's own AX tree on
/// the main thread without stalling or deadlocking the `desktop-input` worker.
#[cfg(any(target_os = "macos", test))]
pub(crate) struct SelfFocusDispatcher<R> {
    shared: std::sync::Arc<SelfFocusShared<R>>,
    active: bool,
    epoch: u64,
}

#[cfg(any(target_os = "macos", test))]
struct SelfFocusShared<R> {
    in_flight: std::sync::atomic::AtomicBool,
    cancelled: std::sync::atomic::AtomicBool,
    epoch: std::sync::atomic::AtomicU64,
    latest: std::sync::Mutex<Option<(u64, FocusSample<R>)>>,
}

#[cfg(any(target_os = "macos", test))]
impl<R> SelfFocusDispatcher<R> {
    pub(crate) fn new() -> Self {
        Self {
            shared: std::sync::Arc::new(SelfFocusShared {
                in_flight: std::sync::atomic::AtomicBool::new(false),
                cancelled: std::sync::atomic::AtomicBool::new(false),
                epoch: std::sync::atomic::AtomicU64::new(0),
                latest: std::sync::Mutex::new(None),
            }),
            active: false,
            epoch: 0,
        }
    }

    pub(crate) fn enter_external(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        self.advance_epoch();
    }

    pub(crate) fn poll_self<D, S>(&mut self, dispatch: D, sample: S) -> Option<FocusSample<R>>
    where
        R: Copy + Send + 'static,
        D: FnOnce(Box<dyn FnOnce() + Send>),
        S: FnOnce() -> FocusSample<R> + Send + 'static,
    {
        use std::sync::Arc;
        use std::sync::atomic::Ordering;

        if !self.active {
            self.active = true;
            self.advance_epoch();
        }
        let request_epoch = self.epoch;
        let cached = self
            .shared
            .latest
            .lock()
            .ok()
            .and_then(|latest| latest.filter(|(epoch, _)| *epoch == request_epoch))
            .map(|(_, sample)| sample);

        if self
            .shared
            .in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            struct InFlightGuard<R>(Arc<SelfFocusShared<R>>);
            impl<R> Drop for InFlightGuard<R> {
                fn drop(&mut self) {
                    self.0.in_flight.store(false, Ordering::Release);
                }
            }

            let guard = InFlightGuard(Arc::clone(&self.shared));
            dispatch(Box::new(move || {
                let guard = guard;
                let shared = &guard.0;
                if shared.cancelled.load(Ordering::Acquire)
                    || shared.epoch.load(Ordering::Acquire) != request_epoch
                {
                    return;
                }
                let sampled = sample();
                if shared.cancelled.load(Ordering::Acquire)
                    || shared.epoch.load(Ordering::Acquire) != request_epoch
                {
                    return;
                }
                if let Ok(mut latest) = shared.latest.lock() {
                    *latest = Some((request_epoch, sampled));
                }
            }));
        }

        cached
    }

    fn advance_epoch(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.shared
            .epoch
            .store(self.epoch, std::sync::atomic::Ordering::Release);
        if let Ok(mut latest) = self.shared.latest.lock() {
            *latest = None;
        }
    }
}

#[cfg(any(target_os = "macos", test))]
impl<R> Drop for SelfFocusDispatcher<R> {
    fn drop(&mut self) {
        self.shared
            .cancelled
            .store(true, std::sync::atomic::Ordering::Release);
        self.advance_epoch();
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Default)]
pub(crate) struct MacOsElementInfo<'a> {
    pub(crate) role: Option<&'a str>,
    pub(crate) subrole: Option<&'a str>,
    pub(crate) enabled: Option<bool>,
    pub(crate) value_settable: Option<bool>,
    pub(crate) editable: Option<bool>,
    pub(crate) has_insertion_point: bool,
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn classify_macos_element(info: MacOsElementInfo<'_>) -> TextInputFocus {
    if info.enabled == Some(false) {
        return TextInputFocus::default();
    }
    let secure = matches!(info.subrole, Some("AXSecureTextField"))
        || matches!(info.role, Some("AXSecureTextField"));
    if secure {
        return TextInputFocus {
            focused: true,
            secure: true,
            activated: false,
        };
    }
    let focused = match info.role {
        Some("AXTextField" | "AXSearchField" | "AXComboBox") => {
            info.value_settable != Some(false) || info.editable == Some(true)
        }
        Some("AXTextArea") => {
            info.value_settable == Some(true)
                || info.editable == Some(true)
                || info.has_insertion_point
        }
        Some("AXWebArea" | "AXGroup") => info.editable == Some(true),
        _ => false,
    };
    TextInputFocus {
        focused,
        secure: false,
        activated: false,
    }
}

#[cfg(any(target_os = "windows", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowsUiaControlType {
    Edit,
    ComboBox,
    Document,
    Container,
    Other,
}

#[cfg(any(target_os = "windows", test))]
#[derive(Default)]
pub(crate) struct WindowsUiaElementInfo {
    pub(crate) control_type: Option<WindowsUiaControlType>,
    pub(crate) enabled: Option<bool>,
    pub(crate) is_password: bool,
    pub(crate) value_is_read_only: Option<bool>,
    pub(crate) has_caret: bool,
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn classify_windows_uia_element(info: WindowsUiaElementInfo) -> TextInputFocus {
    if info.enabled == Some(false) {
        return TextInputFocus::default();
    }
    if info.is_password {
        return TextInputFocus {
            focused: true,
            secure: true,
            activated: false,
        };
    }
    let focused = match info.control_type {
        Some(WindowsUiaControlType::Edit) => info.value_is_read_only != Some(true),
        Some(WindowsUiaControlType::ComboBox) => info.value_is_read_only == Some(false),
        Some(WindowsUiaControlType::Document) => {
            info.value_is_read_only == Some(false) || info.has_caret
        }
        Some(WindowsUiaControlType::Container) | None => info.has_caret,
        Some(WindowsUiaControlType::Other) => false,
    };
    TextInputFocus {
        focused,
        secure: false,
        activated: false,
    }
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn classify_windows_focus(
    class_name: Option<&str>,
    window_style: u32,
    has_caret: bool,
) -> TextInputFocus {
    const ES_PASSWORD: u32 = 0x0020;
    const ES_READONLY: u32 = 0x0800;

    if let Some(name) = class_name {
        let lower = name.to_ascii_lowercase();
        if lower == "edit" || lower.contains("richedit") {
            if window_style & ES_READONLY != 0 {
                return TextInputFocus::default();
            }
            return TextInputFocus {
                focused: true,
                secure: window_style & ES_PASSWORD != 0,
                activated: false,
            };
        }
    }
    TextInputFocus {
        focused: has_caret,
        secure: false,
        activated: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_classifies_by_accessibility_capabilities() {
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextField"),
                enabled: Some(true),
                value_settable: Some(true),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextField"),
                subrole: Some("AXSecureTextField"),
                enabled: Some(true),
                value_settable: Some(false),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: true,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextField"),
                subrole: Some("AXSecureTextField"),
                enabled: Some(false),
                value_settable: Some(true),
                ..Default::default()
            }),
            TextInputFocus::default()
        );
        // Read-only AXTextArea without an insertion point does not trigger.
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextArea"),
                enabled: Some(true),
                value_settable: Some(false),
                ..Default::default()
            }),
            TextInputFocus::default()
        );
        // Editable AXTextArea or one exposing an active insertion point triggers.
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextArea"),
                enabled: Some(true),
                value_settable: Some(true),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXTextArea"),
                enabled: Some(true),
                value_settable: Some(false),
                has_insertion_point: true,
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXWebArea"),
                enabled: Some(true),
                editable: Some(true),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_macos_element(MacOsElementInfo {
                role: Some("AXButton"),
                enabled: Some(true),
                value_settable: Some(true),
                ..Default::default()
            }),
            TextInputFocus::default()
        );
    }

    #[test]
    fn windows_classifies_by_edit_control_and_caret() {
        assert_eq!(
            classify_windows_focus(Some("Edit"), 0, false),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_windows_focus(Some("RICHEDIT50W"), 0x0020, true),
            TextInputFocus {
                focused: true,
                secure: true,
                activated: false,
            }
        );
        assert_eq!(
            classify_windows_focus(Some("Edit"), 0x0800, true),
            TextInputFocus::default()
        );
        assert_eq!(
            classify_windows_focus(Some("Chrome_RenderWidgetHostHWND"), 0, true),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_windows_focus(Some("Chrome_RenderWidgetHostHWND"), 0, false),
            TextInputFocus::default()
        );
    }

    #[test]
    fn windows_uia_classifies_by_accessibility_properties() {
        // Password fields (LogonUI PIN/password, browser <input type="password">, WinUI PasswordBox).
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::Edit),
                enabled: Some(true),
                is_password: true,
                value_is_read_only: Some(true),
                has_caret: false,
            }),
            TextInputFocus {
                focused: true,
                secure: true,
                activated: false,
            }
        );
        // Disabled password control does not trigger.
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::Edit),
                enabled: Some(false),
                is_password: true,
                ..Default::default()
            }),
            TextInputFocus::default()
        );
        // Editable Edit vs read-only Edit.
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::Edit),
                enabled: Some(true),
                value_is_read_only: Some(false),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::Edit),
                enabled: Some(true),
                value_is_read_only: Some(true),
                ..Default::default()
            }),
            TextInputFocus::default()
        );
        // Non-editable webpage Document stays unfocused; editable Document or caret triggers.
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::Document),
                enabled: Some(true),
                value_is_read_only: Some(true),
                has_caret: false,
                ..Default::default()
            }),
            TextInputFocus::default()
        );
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::Document),
                enabled: Some(true),
                value_is_read_only: Some(false),
                has_caret: false,
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::Document),
                enabled: Some(true),
                has_caret: true,
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        // ComboBox requires writable ValuePattern.
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::ComboBox),
                enabled: Some(true),
                value_is_read_only: Some(false),
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::ComboBox),
                enabled: Some(true),
                value_is_read_only: None,
                ..Default::default()
            }),
            TextInputFocus::default()
        );
        // Non-text controls (e.g. UAC buttons) do not trigger even if a stale caret exists.
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::Other),
                enabled: Some(true),
                has_caret: true,
                ..Default::default()
            }),
            TextInputFocus::default()
        );
        // Custom container with an active Win32 caret still triggers.
        assert_eq!(
            classify_windows_uia_element(WindowsUiaElementInfo {
                control_type: Some(WindowsUiaControlType::Container),
                enabled: Some(true),
                has_caret: true,
                ..Default::default()
            }),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );
    }

    #[test]
    fn self_focus_dispatcher_coalesces_in_flight_jobs_and_serves_cached_sample() {
        let mut dispatcher = SelfFocusDispatcher::<(f64, f64)>::new();
        let mut queue: Vec<Box<dyn FnOnce() + Send>> = Vec::new();
        let focused = FocusSample {
            focus: Some(TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }),
            rect: Some((10.0, 20.0)),
        };
        let blurred = FocusSample {
            focus: Some(TextInputFocus::default()),
            rect: None,
        };

        assert_eq!(
            dispatcher.poll_self(|job| queue.push(job), move || focused),
            None
        );
        assert_eq!(queue.len(), 1);

        // Second poll while job 1 is still pending must not pile up main-queue work.
        assert_eq!(
            dispatcher.poll_self(|job| queue.push(job), move || blurred),
            None
        );
        assert_eq!(queue.len(), 1);

        queue.remove(0)();
        assert_eq!(
            dispatcher.poll_self(|job| queue.push(job), move || blurred),
            Some(focused)
        );
        assert_eq!(queue.len(), 1);

        queue.remove(0)();
        assert_eq!(
            dispatcher.poll_self(|job| queue.push(job), move || focused),
            Some(blurred)
        );
    }

    #[test]
    fn self_focus_dispatcher_discards_stale_sample_after_switching_to_external_app() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};

        let mut dispatcher = SelfFocusDispatcher::<u32>::new();
        let mut queue: Vec<Box<dyn FnOnce() + Send>> = Vec::new();
        let sampled = Arc::new(AtomicBool::new(false));
        let sampled_flag = Arc::clone(&sampled);

        assert_eq!(
            dispatcher.poll_self(
                |job| queue.push(job),
                move || {
                    sampled_flag.store(true, Ordering::SeqCst);
                    FocusSample {
                        focus: Some(TextInputFocus {
                            focused: true,
                            secure: false,
                            activated: false,
                        }),
                        rect: Some(1),
                    }
                },
            ),
            None
        );

        dispatcher.enter_external();
        queue.remove(0)();
        assert!(!sampled.load(Ordering::SeqCst));

        // Returning to self starts a new epoch without leaking any previous result.
        assert_eq!(
            dispatcher.poll_self(
                |job| queue.push(job),
                || FocusSample {
                    focus: Some(TextInputFocus::default()),
                    rect: None,
                },
            ),
            None
        );
        assert_eq!(queue.len(), 1);
    }

    #[test]
    fn self_focus_dispatcher_cancels_on_drop_and_recovers_if_job_dropped_unrun() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};

        let mut dispatcher = SelfFocusDispatcher::<u32>::new();
        let mut dropped_unrun = false;
        assert_eq!(
            dispatcher.poll_self(
                |job| {
                    drop(job);
                    dropped_unrun = true;
                },
                || FocusSample {
                    focus: Some(TextInputFocus::default()),
                    rect: None,
                },
            ),
            None
        );
        assert!(dropped_unrun);

        let ran_after_drop = Arc::new(AtomicBool::new(false));
        let ran_flag = Arc::clone(&ran_after_drop);
        let mut queued = None;
        assert_eq!(
            dispatcher.poll_self(
                |job| queued = Some(job),
                move || {
                    ran_flag.store(true, Ordering::SeqCst);
                    FocusSample {
                        focus: Some(TextInputFocus::default()),
                        rect: None,
                    }
                },
            ),
            None
        );
        let job = queued.expect("unrun job released in_flight guard");
        drop(dispatcher);
        job();
        assert!(!ran_after_drop.load(Ordering::SeqCst));
    }
}
