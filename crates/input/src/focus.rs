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

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(target_os = "linux", not(target_env = "ohos")),
    test
))]
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct FocusSample<R> {
    pub(crate) focus: Option<TextInputFocus>,
    pub(crate) rect: Option<R>,
}

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(target_os = "linux", not(target_env = "ohos")),
    test
))]
pub(crate) struct FocusProbe<R> {
    worker: crate::background_poll::BackgroundPoll<u64, FocusSample<R>>,
    revision: u64,
    pub(crate) rect: Option<R>,
}

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(target_os = "linux", not(target_env = "ohos")),
    test
))]
impl<R: Send + 'static> FocusProbe<R> {
    pub(crate) fn new<F: FnMut(u64) -> FocusSample<R>>(
        runtime: &crate::background_poll::ObserverRuntime,
        init: impl FnOnce() -> F + Send + 'static,
    ) -> Self {
        Self {
            worker: crate::background_poll::BackgroundPoll::new(runtime, init),
            revision: 0,
            rect: None,
        }
    }

    /// A pre-click or previous-desktop result cannot describe the new focus.
    pub(crate) fn invalidate(&mut self) {
        self.revision = self.revision.wrapping_add(1);
        self.rect = None;
    }

    pub(crate) fn poll(&mut self) -> Option<TextInputFocus> {
        let sample = self.worker.poll(self.revision)?;
        self.rect = sample.rect;
        sample.focus
    }
}

/// AppKit runs self-process AX queries on the main queue. Dropping the
/// reply receiver invalidates a query, even if it has already started.
#[cfg(any(target_os = "macos", test))]
pub(crate) struct SelfFocusDispatcher<R> {
    slot: std::sync::Arc<tokio::sync::Semaphore>,
    pending: Option<tokio::sync::oneshot::Receiver<FocusSample<R>>>,
    latest: Option<FocusSample<R>>,
}

#[cfg(any(target_os = "macos", test))]
impl<R: Copy + Send + 'static> SelfFocusDispatcher<R> {
    pub(crate) fn new() -> Self {
        Self {
            slot: std::sync::Arc::new(tokio::sync::Semaphore::new(1)),
            pending: None,
            latest: None,
        }
    }

    pub(crate) fn enter_external(&mut self) {
        self.pending = None;
        self.latest = None;
    }

    pub(crate) fn poll_self(
        &mut self,
        dispatch: impl FnOnce(Box<dyn FnOnce() + Send>),
        sample: impl FnOnce() -> FocusSample<R> + Send + 'static,
    ) -> Option<FocusSample<R>> {
        use tokio::sync::oneshot::{self, error::TryRecvError};

        if let Some(response) = &mut self.pending {
            match response.try_recv() {
                Ok(value) => self.latest = Some(value),
                Err(TryRecvError::Empty) => return self.latest,
                Err(TryRecvError::Closed) => {}
            }
            self.pending = None;
        }
        // A cancelled block may still be queued. Its permit bounds the queue
        // across repeated focus changes until AppKit runs or drops the block.
        if let Ok(slot) = self.slot.clone().try_acquire_owned() {
            let (reply, response) = oneshot::channel();
            self.pending = Some(response);
            dispatch(Box::new(move || {
                let _slot = slot;
                if !reply.is_closed() {
                    let _ = reply.send(sample());
                }
            }));
        }
        self.latest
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

/// AT-SPI2 `AtspiRole` and `AtspiStateType` values from `atspi/atspi-constants.h`.
#[cfg(any(all(target_os = "linux", not(target_env = "ohos")), test))]
pub(crate) mod linux_atspi {
    pub(crate) const ROLE_PASSWORD_TEXT: u32 = 40;
    pub(crate) const ROLE_TERMINAL: u32 = 60;
    #[cfg(test)]
    pub(crate) const ROLE_ENTRY: u32 = 79;

    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    pub(crate) const STATE_ACTIVE: u32 = 1;
    pub(crate) const STATE_EDITABLE: u32 = 7;
    pub(crate) const STATE_ENABLED: u32 = 8;
    pub(crate) const STATE_FOCUSED: u32 = 12;
    pub(crate) const STATE_SENSITIVE: u32 = 24;
    pub(crate) const STATE_READ_ONLY: u32 = 43;

    pub(crate) fn state_has(states: &[u32], bit: u32) -> bool {
        let word = (bit / 32) as usize;
        let offset = bit % 32;
        states
            .get(word)
            .is_some_and(|bits| (bits & (1u32 << offset)) != 0)
    }
}

#[cfg(any(all(target_os = "linux", not(target_env = "ohos")), test))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct LinuxAccessibleInfo {
    pub(crate) role: u32,
    pub(crate) enabled: bool,
    pub(crate) sensitive: bool,
    pub(crate) editable: bool,
    pub(crate) read_only: bool,
}

#[cfg(any(all(target_os = "linux", not(target_env = "ohos")), test))]
impl LinuxAccessibleInfo {
    pub(crate) fn from_atspi(role: u32, states: &[u32]) -> Self {
        use linux_atspi::{
            STATE_EDITABLE, STATE_ENABLED, STATE_READ_ONLY, STATE_SENSITIVE, state_has,
        };
        Self {
            role,
            enabled: state_has(states, STATE_ENABLED),
            sensitive: state_has(states, STATE_SENSITIVE),
            editable: state_has(states, STATE_EDITABLE),
            read_only: state_has(states, STATE_READ_ONLY),
        }
    }
}

#[cfg(any(all(target_os = "linux", not(target_env = "ohos")), test))]
pub(crate) fn classify_linux_focus(
    element: Option<LinuxAccessibleInfo>,
    screen_locked: bool,
) -> TextInputFocus {
    use linux_atspi::{ROLE_PASSWORD_TEXT, ROLE_TERMINAL};

    if let Some(info) = element {
        if !info.enabled || !info.sensitive {
            return if screen_locked {
                TextInputFocus {
                    focused: true,
                    secure: true,
                    activated: false,
                }
            } else {
                TextInputFocus::default()
            };
        }
        if info.role == ROLE_PASSWORD_TEXT {
            return TextInputFocus {
                focused: true,
                secure: true,
                activated: false,
            };
        }
        if info.read_only {
            return TextInputFocus::default();
        }
        if info.role == ROLE_TERMINAL || info.editable {
            return TextInputFocus {
                focused: true,
                secure: screen_locked,
                activated: false,
            };
        }
        return TextInputFocus::default();
    }

    if screen_locked {
        TextInputFocus {
            focused: true,
            secure: true,
            activated: false,
        }
    } else {
        TextInputFocus::default()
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
        // Repeated switches before AppKit handles the cancelled block must
        // neither reuse its sample nor enqueue more callbacks.
        for _ in 0..10 {
            assert_eq!(
                dispatcher.poll_self(|job| queue.push(job), || unreachable!()),
                None
            );
            dispatcher.enter_external();
        }
        assert_eq!(queue.len(), 1);
        queue.remove(0)();
        assert!(!sampled.load(Ordering::SeqCst));

        // Returning to self starts a new request without leaking any previous result.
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
        let job = queued.expect("unrun job released its permit");
        drop(dispatcher);
        job();
        assert!(!ran_after_drop.load(Ordering::SeqCst));
    }

    #[test]
    fn linux_classifies_atspi_password_text_and_lock_screen_states() {
        use linux_atspi::*;
        let bits = |states: &[u32]| -> [u32; 2] {
            let mut out = [0u32; 2];
            for &s in states {
                out[(s / 32) as usize] |= 1u32 << (s % 32);
            }
            out
        };

        // AT-SPI2 password field -> focused + secure.
        let pw = LinuxAccessibleInfo::from_atspi(
            ROLE_PASSWORD_TEXT,
            &bits(&[
                STATE_ENABLED,
                STATE_SENSITIVE,
                STATE_EDITABLE,
                STATE_FOCUSED,
            ]),
        );
        assert_eq!(
            classify_linux_focus(Some(pw), false),
            TextInputFocus {
                focused: true,
                secure: true,
                activated: false,
            }
        );

        // Disabled password field outside lock screen -> not focused.
        let disabled_pw = LinuxAccessibleInfo::from_atspi(
            ROLE_PASSWORD_TEXT,
            &bits(&[STATE_SENSITIVE, STATE_EDITABLE]),
        );
        assert_eq!(
            classify_linux_focus(Some(disabled_pw), false),
            TextInputFocus::default()
        );

        // Editable text entry -> focused, non-secure.
        let entry = LinuxAccessibleInfo::from_atspi(
            ROLE_ENTRY,
            &bits(&[STATE_ENABLED, STATE_SENSITIVE, STATE_EDITABLE]),
        );
        assert_eq!(
            classify_linux_focus(Some(entry), false),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );

        // Read-only entry (STATE_READ_ONLY = 43 -> word 1 bit 11) -> not focused.
        let readonly_entry = LinuxAccessibleInfo::from_atspi(
            ROLE_ENTRY,
            &bits(&[
                STATE_ENABLED,
                STATE_SENSITIVE,
                STATE_EDITABLE,
                STATE_READ_ONLY,
            ]),
        );
        assert_eq!(
            classify_linux_focus(Some(readonly_entry), false),
            TextInputFocus::default()
        );

        // Terminal role -> focused, non-secure.
        let terminal = LinuxAccessibleInfo::from_atspi(
            ROLE_TERMINAL,
            &bits(&[STATE_ENABLED, STATE_SENSITIVE]),
        );
        assert_eq!(
            classify_linux_focus(Some(terminal), false),
            TextInputFocus {
                focused: true,
                secure: false,
                activated: false,
            }
        );

        // Non-editable button -> not focused.
        let button = LinuxAccessibleInfo::from_atspi(43, &bits(&[STATE_ENABLED, STATE_SENSITIVE]));
        assert_eq!(
            classify_linux_focus(Some(button), false),
            TextInputFocus::default()
        );

        // Lock screen fallback when AT-SPI2 exposes no element -> focused + secure.
        assert_eq!(
            classify_linux_focus(None, true),
            TextInputFocus {
                focused: true,
                secure: true,
                activated: false,
            }
        );
        assert_eq!(classify_linux_focus(None, false), TextInputFocus::default());
    }
}
